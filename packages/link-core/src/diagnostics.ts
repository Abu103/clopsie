/** Discovery diagnostics for `link devices --explain` (common LAN/mDNS/firewall failures). */

import { execFile } from "node:child_process";
import type { DiscoveredPeer, DiscoverySource, LocalInterfaceInfo } from "./discovery.js";
import type { DiscoveryDiagnostic, DiscoverySourceResult } from "./ladder.js";
import {
  isTailscaleAddress,
  isVpnInterfaceName,
  listLocalInterfaces,
} from "./network.js";
import { LINK_DEFAULT_PORT } from "./protocol.js";

export interface WindowsFirewallRuleSummary {
  name: string;
  action: "allow" | "block";
  program?: string;
  localPort?: string;
  profiles?: string;
}

export interface WindowsNetworkProfile {
  interfaceAlias: string;
  name: string;
  category: "public" | "private" | "domain" | "unknown";
}

export interface WindowsFirewallInspection {
  enabled: boolean;
  rulesAllowLink: boolean;
  detail?: string;
  executablePath?: string;
  profileStates?: { domain: boolean | null; private: boolean | null; public: boolean | null };
  inboundAllowRules?: WindowsFirewallRuleSummary[];
  inboundBlockRules?: WindowsFirewallRuleSummary[];
  networkProfiles?: WindowsNetworkProfile[];
  publicNetworkProfiles?: WindowsNetworkProfile[];
  firewallCommands?: string[];
  networkCommands?: string[];
  firewallStateKnown?: boolean;
  rulesKnown?: boolean;
  profilesKnown?: boolean;
  unknown?: boolean;
  unknownReasons?: string[];
}

export interface WindowsFirewallInspectOptions {
  /** Executable whose inbound firewall rules should be inspected; defaults to process.execPath. */
  executablePath?: string;
}

export interface DiagnosticCommandResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

export interface DiagnosticCommandRunner {
  run(command: string, args: string[], options?: { timeoutMs?: number }): Promise<DiagnosticCommandResult>;
}

export class NodeDiagnosticCommandRunner implements DiagnosticCommandRunner {
  run(command: string, args: string[], options: { timeoutMs?: number } = {}): Promise<DiagnosticCommandResult> {
    return new Promise((resolvePromise) => {
      execFile(
        command,
        args,
        { timeout: options.timeoutMs ?? 4000, windowsHide: true, maxBuffer: 4 * 1024 * 1024 },
        (error, stdout, stderr) => {
          let exitCode = 0;
          if (error) {
            const status = (error as { status?: number }).status;
            if (typeof status === "number") exitCode = status;
            else if ((error as NodeJS.ErrnoException).code === "ENOENT") exitCode = 127;
            else exitCode = 1;
          }
          resolvePromise({ stdout: String(stdout ?? ""), stderr: String(stderr ?? ""), exitCode });
        },
      );
    });
  }
}

const NETWORK_PROFILE_COMMAND = "powershell.exe";
const NETWORK_PROFILE_ARGS = [
  "-NoProfile",
  "-NonInteractive",
  "-Command",
  "Get-NetConnectionProfile | ForEach-Object { $_.InterfaceAlias + '|' + $_.Name + '|' + $_.NetworkCategory.ToString() }",
];

function summarizeError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.replace(/[\u0000-\u001f\u007f]+/g, " ").trim().slice(0, 160) || "command unavailable";
}

function sanitizeText(value: string, maxLength = 200): string {
  return value.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, maxLength);
}

function normalizeWindowsPath(value: string): string {
  return value.trim().replace(/^"+|"+$/g, "").replace(/\\/g, "/").toLowerCase();
}

function windowsBaseName(value: string): string {
  const normalized = normalizeWindowsPath(value);
  const separator = normalized.lastIndexOf("/");
  return separator >= 0 ? normalized.slice(separator + 1) : normalized;
}

function parseFirewallProfileStates(output: string): {
  domain: boolean | null;
  private: boolean | null;
  public: boolean | null;
} {
  const states: { domain: boolean | null; private: boolean | null; public: boolean | null } = {
    domain: null,
    private: null,
    public: null,
  };
  let current: "domain" | "private" | "public" | null = null;
  for (const rawLine of output.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const header = /(domain|private|public)\s+profile\s+settings/i.exec(line);
    if (header) {
      current = header[1].toLowerCase() as "domain" | "private" | "public";
      continue;
    }
    if (!current) continue;
    const stateMatch = /(?:state|status|zustand)\s*[:=]?\s*(on|off|an|aus|true|false)\b/i.exec(line);
    const bare = /^(on|off|an|aus|true|false)$/i.exec(line);
    const token = stateMatch?.[1] ?? bare?.[1];
    if (token) {
      const normalized = token.toLowerCase();
      states[current] = normalized === "on" || normalized === "an" || normalized === "true";
      current = null;
    }
  }
  const parsedAny = states.domain !== null || states.private !== null || states.public !== null;
  if (!parsedAny) {
    const onMatches = output.match(/\bON\b/gi) ?? [];
    const offMatches = output.match(/\bOFF\b/gi) ?? [];
    if (onMatches.length > 0 && offMatches.length === 0) {
      states.domain = true;
      states.private = true;
      states.public = true;
    } else if (onMatches.length === 0 && offMatches.length > 0) {
      states.domain = false;
      states.private = false;
      states.public = false;
    }
  }
  return states;
}

function parseNetshRules(output: string): WindowsFirewallRuleSummary[] {
  const rules: WindowsFirewallRuleSummary[] = [];
  let fields: Map<string, string> | null = null;
  const flush = () => {
    if (!fields) return;
    const name = sanitizeText(fields.get("name") ?? "");
    const actionRaw = (fields.get("action") ?? "").trim().toLowerCase();
    const action: "allow" | "block" | null =
      actionRaw === "allow" || actionRaw === "zulassen"
        ? "allow"
        : actionRaw === "block" || actionRaw === "blockieren"
          ? "block"
          : null;
    const enabledRaw = (fields.get("enabled") ?? "").trim().toLowerCase();
    const enabled = enabledRaw === "" || !/^(no|false|nein|aus)$/.test(enabledRaw);
    const direction = (fields.get("direction") ?? "in").trim().toLowerCase();
    if (name && action && enabled && (direction === "" || direction.includes("in"))) {
      const summary: WindowsFirewallRuleSummary = { name, action };
      const program = fields.get("program");
      if (program) summary.program = sanitizeText(program, 520);
      const localPort = fields.get("localport");
      if (localPort) summary.localPort = sanitizeText(localPort, 120);
      const profiles = fields.get("profiles");
      if (profiles) summary.profiles = sanitizeText(profiles, 120);
      rules.push(summary);
    }
    fields = null;
  };
  for (const rawLine of output.split(/\r?\n/)) {
    const match = /^\s*([^:]+?)\s*:\s*(.*)$/.exec(rawLine);
    if (!match) continue;
    const key = match[1].trim().toLowerCase();
    const value = match[2].trim();
    if (key === "rule name" || key === "regelname") {
      flush();
      fields = new Map<string, string>();
      fields.set("name", value);
      continue;
    }
    if (!fields) continue;
    if (key === "enabled" || key === "aktiviert") fields.set("enabled", value);
    else if (key === "direction" || key === "richtung") fields.set("direction", value);
    else if (key === "action" || key === "aktion") fields.set("action", value);
    else if (key === "program" || key === "programm") fields.set("program", value);
    else if (key === "localport" || key === "lokaler port") fields.set("localport", value);
    else if (key === "profiles" || key === "profile") fields.set("profiles", value);
  }
  flush();
  return rules;
}

function localPortMatches(portField: string | undefined, port: number): boolean {
  if (!portField) return false;
  const target = String(port);
  return portField
    .split(/[,\s]+/)
    .map((token) => token.trim().toLowerCase().replace(/^tcp:/, ""))
    .some((token) => token === target);
}

function ruleMatchesLink(rule: WindowsFirewallRuleSummary, executablePath?: string): boolean {
  if (/\bclopsie\b/i.test(rule.name)) return true;
  if (localPortMatches(rule.localPort, LINK_DEFAULT_PORT)) return true;
  const program = rule.program?.trim();
  if (!program || /^any$/i.test(program)) return false;
  const normalizedProgram = normalizeWindowsPath(program);
  if (executablePath) {
    const normalizedExecutable = normalizeWindowsPath(executablePath);
    if (normalizedProgram === normalizedExecutable) return true;
    const executableBase = windowsBaseName(executablePath);
    if (executableBase && windowsBaseName(program) === executableBase) return true;
  }
  return /clopsie/i.test(windowsBaseName(program));
}

function parseNetworkProfiles(output: string): WindowsNetworkProfile[] {
  const profiles: WindowsNetworkProfile[] = [];
  for (const rawLine of output.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || !line.includes("|")) continue;
    const parts = line.split("|");
    if (parts.length < 3) continue;
    const interfaceAlias = sanitizeText(parts[0]);
    const name = sanitizeText(parts.slice(1, -1).join("|"));
    const categoryRaw = parts[parts.length - 1].trim().toLowerCase();
    let category: WindowsNetworkProfile["category"] = "unknown";
    if (categoryRaw === "public") category = "public";
    else if (categoryRaw === "private") category = "private";
    else if (categoryRaw === "domain" || categoryRaw === "domainauthenticated") category = "domain";
    if (!interfaceAlias && !name) continue;
    profiles.push({ interfaceAlias, name, category });
  }
  return profiles;
}

function commandValue(value: string, maxLength = 260): string {
  return value.replace(/[\u0000-\u001f\u007f"]+/g, "'").trim().slice(0, maxLength);
}

function firewallRemediationCommands(
  executablePath: string | undefined,
  blockRules: readonly WindowsFirewallRuleSummary[],
): string[] {
  const commands: string[] = [];
  const seen = new Set<string>();
  for (const rule of blockRules) {
    const name = commandValue(rule.name);
    if (!name || seen.has(name)) continue;
    seen.add(name);
    commands.push(`netsh advfirewall firewall delete rule name="${name}"`);
  }
  const executable = executablePath ? commandValue(executablePath) : undefined;
  const program = executable ? ` program="${executable}"` : "";
  commands.push(
    `netsh advfirewall firewall add rule name="Clopsie Link" dir=in action=allow${program} protocol=TCP localport=${LINK_DEFAULT_PORT} profile=private enable=yes`,
  );
  return commands;
}

function networkRemediationCommands(profiles: readonly WindowsNetworkProfile[]): string[] {
  const commands: string[] = [];
  const seen = new Set<string>();
  for (const profile of profiles) {
    if (profile.category !== "public") continue;
    const alias = (profile.interfaceAlias || profile.name).replace(/'/g, "''").replace(/[\u0000-\u001f\u007f]+/g, " ");
    const target = alias.trim().slice(0, 200);
    if (!target || seen.has(target)) continue;
    seen.add(target);
    commands.push(
      `powershell -NoProfile -Command "Set-NetConnectionProfile -InterfaceAlias '${target}' -NetworkCategory Private"`,
    );
  }
  return commands;
}

export async function inspectWindowsFirewall(
  runner: DiagnosticCommandRunner = new NodeDiagnosticCommandRunner(),
  options: WindowsFirewallInspectOptions = {},
): Promise<WindowsFirewallInspection> {
  const executablePath = options.executablePath?.trim() || process.execPath;
  const unknownReasons: string[] = [];
  let profileStates: { domain: boolean | null; private: boolean | null; public: boolean | null } = {
    domain: null,
    private: null,
    public: null,
  };
  let firewallStateKnown = false;
  let enabled = false;
  try {
    const state = await runner.run("netsh", ["advfirewall", "show", "allprofiles", "state"], { timeoutMs: 3000 });
    if (state.exitCode === 0) {
      profileStates = parseFirewallProfileStates(state.stdout);
      firewallStateKnown = profileStates.domain !== null || profileStates.private !== null || profileStates.public !== null;
      if (!firewallStateKnown) {
        unknownReasons.push("Windows Firewall state output could not be parsed");
      } else {
        enabled = profileStates.domain === true || profileStates.private === true || profileStates.public === true;
      }
    } else {
      unknownReasons.push(`Windows Firewall state unavailable (netsh exit ${state.exitCode})`);
    }
  } catch (error) {
    unknownReasons.push(`Windows Firewall state unavailable (${summarizeError(error)})`);
  }

  const stateValues = [profileStates.domain, profileStates.private, profileStates.public];
  const allProfilesOff =
    firewallStateKnown &&
    stateValues.some((value) => value === false) &&
    stateValues.every((value) => value !== true);

  let rulesKnown = false;
  let inboundAllowRules: WindowsFirewallRuleSummary[] = [];
  let inboundBlockRules: WindowsFirewallRuleSummary[] = [];
  let rulesAllowLink = false;
  if (allProfilesOff) {
    rulesKnown = true;
    rulesAllowLink = true;
  } else {
    try {
      const rules = await runner.run(
        "netsh",
        ["advfirewall", "firewall", "show", "rule", "name=all", "dir=in", "verbose"],
        { timeoutMs: 4000 },
      );
      if (rules.exitCode === 0) {
        const parsed = parseNetshRules(rules.stdout);
        inboundAllowRules = parsed.filter((rule) => rule.action === "allow" && ruleMatchesLink(rule, executablePath));
        inboundBlockRules = parsed.filter((rule) => rule.action === "block" && ruleMatchesLink(rule, executablePath));
        rulesKnown = true;
        rulesAllowLink = inboundBlockRules.length === 0 && inboundAllowRules.length > 0;
      } else {
        unknownReasons.push(`inbound firewall rules unavailable (netsh exit ${rules.exitCode})`);
      }
    } catch (error) {
      unknownReasons.push(`inbound firewall rules unavailable (${summarizeError(error)})`);
    }
  }

  let profilesKnown = false;
  let networkProfiles: WindowsNetworkProfile[] = [];
  try {
    const profiles = await runner.run(NETWORK_PROFILE_COMMAND, NETWORK_PROFILE_ARGS, { timeoutMs: 4000 });
    if (profiles.exitCode === 0) {
      networkProfiles = parseNetworkProfiles(profiles.stdout);
      if (networkProfiles.length > 0) {
        profilesKnown = true;
      } else {
        unknownReasons.push("active network profile unavailable (Get-NetConnectionProfile returned no active profiles)");
      }
    } else {
      unknownReasons.push(`active network profile unavailable (PowerShell exit ${profiles.exitCode})`);
    }
  } catch (error) {
    unknownReasons.push(`active network profile unavailable (${summarizeError(error)})`);
  }

  const publicNetworkProfiles = networkProfiles.filter((profile) => profile.category === "public");
  const firewallCommands =
    !allProfilesOff && rulesKnown && (inboundBlockRules.length > 0 || !rulesAllowLink)
      ? firewallRemediationCommands(executablePath, inboundBlockRules)
      : [];
  const networkCommands = profilesKnown ? networkRemediationCommands(publicNetworkProfiles) : [];

  let detail: string;
  if (allProfilesOff) {
    detail = "Windows Firewall is off";
  } else if (inboundBlockRules.length > 0) {
    detail = `inbound Block rule for the running executable or Link: ${inboundBlockRules.map((rule) => rule.name).join(", ")}`;
  } else if (!rulesKnown) {
    detail = firewallStateKnown ? "could not read inbound firewall rules" : "Windows Firewall state and inbound rules unknown";
  } else if (!rulesAllowLink) {
    detail = `no enabled inbound Allow rule for Clopsie or TCP ${LINK_DEFAULT_PORT}`;
  } else {
    detail = `found inbound Allow rule(s): ${inboundAllowRules.map((rule) => rule.name).join(", ")}`;
  }

  return {
    enabled,
    rulesAllowLink,
    detail,
    executablePath,
    profileStates,
    inboundAllowRules,
    inboundBlockRules,
    networkProfiles,
    publicNetworkProfiles,
    firewallCommands,
    networkCommands,
    firewallStateKnown,
    rulesKnown,
    profilesKnown,
    unknown: unknownReasons.length > 0,
    ...(unknownReasons.length > 0 ? { unknownReasons } : {}),
  };
}

export interface DiagnoseDiscoveryInput {
  peers: readonly DiscoveredPeer[];
  sources?: readonly DiscoverySourceResult[];
  platform?: NodeJS.Platform;
  interfaces?: readonly LocalInterfaceInfo[];
  /** Precomputed firewall inspection (injectable for tests). */
  firewall?: WindowsFirewallInspection | null;
  /** Injectable firewall probe; defaults to netsh on Windows. */
  firewallCheck?: () => Promise<WindowsFirewallInspection | null> | WindowsFirewallInspection | null;
  firewallRunner?: DiagnosticCommandRunner;
  /** Executable path used to match inbound Windows firewall rules. */
  executablePath?: string;
  pairedPeerCount?: number;
  linkServiceListening?: boolean;
  mdnsError?: string | null;
}

function sourceCount(peers: readonly DiscoveredPeer[], source: DiscoverySource): number {
  return peers.filter((peer) => peer.source === source || peer.sources?.includes(source)).length;
}

export async function diagnoseDiscovery(input: DiagnoseDiscoveryInput): Promise<DiscoveryDiagnostic[]> {
  const diagnostics: DiscoveryDiagnostic[] = [];
  const peers = input.peers;
  const sources = input.sources ?? [];
  const platform = input.platform ?? process.platform;
  const interfaces = input.interfaces ?? listLocalInterfaces();
  const bySource = (source: string): DiscoverySourceResult | undefined =>
    sources.find((entry) => entry.source === source);
  const mdns = bySource("mdns");
  const broadcast = bySource("broadcast");
  const sweep = bySource("subnet-sweep");
  const tailscale = bySource("tailscale");
  const lanDiscoveryPeers = peers.filter(
    (peer) =>
      peer.source === "mdns" ||
      peer.source === "broadcast" ||
      peer.source === "subnet-sweep" ||
      peer.source === "tailscale" ||
      peer.sources?.some((source) => source === "mdns" || source === "broadcast" || source === "subnet-sweep"),
  );
  const mdnsPeers = sourceCount(peers, "mdns");
  const broadcastPeers = sourceCount(peers, "broadcast");
  const sweepPeers = sourceCount(peers, "subnet-sweep");

  const mdnsError = input.mdnsError ?? mdns?.error;
  const mdnsBlockedByError = Boolean(mdnsError && mdnsError.trim().length > 0 && mdns?.skipped !== true);
  const mdnsZeroWhileOthersFound =
    mdns !== undefined && mdns.ok && mdnsPeers === 0 && (broadcastPeers > 0 || sweepPeers > 0);
  if (mdnsBlockedByError || mdnsZeroWhileOthersFound) {
    diagnostics.push({
      code: "mdns_multicast_blocked",
      severity: "warning",
      source: "mdns",
      message: mdnsBlockedByError
        ? `mDNS multicast appears blocked: ${mdnsError}`
        : "mDNS returned no peers while broadcast/subnet discovery found Link devices",
      hint: "Allow UDP multicast 224.0.0.251:5353 in the firewall (and on the Android device), avoid guest Wi-Fi/VPN interfaces, or pair with `clopsie link pair --manual <host:port>`.",
    });
  }

  const broadcastError = broadcast?.error;
  if (
    (broadcastError && broadcastError.trim().length > 0 && broadcast?.skipped !== true) ||
    (broadcast !== undefined && broadcast.ok && broadcastPeers === 0 && sweepPeers > 0)
  ) {
    diagnostics.push({
      code: "broadcast_blocked",
      severity: "warning",
      source: "broadcast",
      message: broadcastError
        ? `UDP broadcast beacon failed: ${broadcastError}`
        : "UDP broadcast found no peers while the subnet sweep found Link devices",
      hint: "Allow UDP 47923 broadcast on the local subnet or use manual host:port pairing.",
    });
  }

  if (sweep?.error && sweep.error.trim().length > 0 && sweep.skipped !== true) {
    diagnostics.push({
      code: "subnet_sweep_failed",
      severity: "warning",
      source: "subnet-sweep",
      message: `Subnet sweep could not run: ${sweep.error}`,
      hint: "Use `--cidr <a.b.c.d/24>` with a smaller range or pass `--manual <host:port>`.",
    });
  }

  const discoveryAttempted = Boolean(mdns || broadcast || sweep);
  if (peers.length === 0 && discoveryAttempted) {
    diagnostics.push({
      code: "ap_isolation",
      severity: "warning",
      message: "No Link device answered on the local subnet; Wi-Fi AP/client isolation or a guest network may be blocking peer-to-peer traffic",
      hint: "Use a non-isolated Wi-Fi network, USB/ADB, a Tailscale address, or manual `--manual <host:port>` pairing.",
    });
  }

  if (platform === "win32") {
    let inspection: WindowsFirewallInspection | null = null;
    let inspectionError: string | null = null;
    try {
      if (input.firewall !== undefined) inspection = input.firewall;
      else if (input.firewallCheck) inspection = await input.firewallCheck();
      else {
        inspection = await inspectWindowsFirewall(input.firewallRunner, {
          ...(input.executablePath === undefined ? {} : { executablePath: input.executablePath }),
        });
      }
    } catch (error) {
      inspection = null;
      inspectionError = summarizeError(error);
    }

    if (!inspection) {
      const reason = inspectionError ?? "the Windows firewall probes could not run";
      diagnostics.push({
        code: "windows_firewall",
        severity: "info",
        message: `Windows Firewall status is unknown: ${reason}`,
        hint: "Could not verify inbound firewall rules for the running executable. Open Windows Security > Firewall & network protection and allow Clopsie on Private networks.",
      });
      diagnostics.push({
        code: "windows_network_profile",
        severity: "info",
        message: `Active Windows network profile is unknown: ${reason}`,
        hint: "Check Windows Settings > Network & internet > Wi-Fi > Network profile type manually and set it to Private.",
      });
    } else {
      const blockRules = inspection.inboundBlockRules ?? [];
      const firewallUnknownReasons = (inspection.unknownReasons ?? []).filter((reason) =>
        /firewall|rule/i.test(reason),
      );
      if (inspection.firewallStateKnown === false || inspection.rulesKnown === false) {
        diagnostics.push({
          code: "windows_firewall",
          severity: "info",
          message: `Windows Firewall status is unknown: ${firewallUnknownReasons.join("; ") || "netsh firewall commands are unavailable"}`,
          hint: "Could not verify inbound firewall rules for the running executable. Open Windows Security > Firewall & network protection and allow Clopsie on Private networks.",
        });
      }
      const blocked = blockRules.length > 0;
      const needsAllow =
        inspection.enabled && inspection.rulesKnown !== false && inspection.rulesAllowLink === false;
      if (blocked || needsAllow) {
        const executableLabel = inspection.executablePath
          ? windowsBaseName(inspection.executablePath) || "Clopsie"
          : "Clopsie";
        const message = blocked
          ? `Windows Firewall has an enabled inbound Block rule for ${executableLabel} (${blockRules.map((rule) => rule.name).join(", ")}); block rules override allow rules, so the phone cannot reach this PC while PC-to-phone transfers still work.`
          : `Windows Firewall is enabled and may block Link: ${inspection.detail ?? `no allow rule for Clopsie or port ${LINK_DEFAULT_PORT}`}`;
        const commands = inspection.firewallCommands ?? [];
        diagnostics.push({
          code: "windows_firewall",
          severity: "warning",
          message,
          hint:
            commands.length > 0
              ? "Run these commands in an elevated Command Prompt or PowerShell to remove the block rule and allow inbound Clopsie on Private networks:"
              : "Allow Clopsie on Private networks for TCP/UDP 47923 and mDNS UDP 5353, or create an inbound allow rule for Clopsie.",
          ...(commands.length > 0 ? { commands } : {}),
        });
      }

      const publicProfiles =
        inspection.publicNetworkProfiles ??
        (inspection.networkProfiles ?? []).filter((profile) => profile.category === "public");
      if (publicProfiles.length > 0) {
        const labels = publicProfiles
          .map((profile) => `"${profile.name || profile.interfaceAlias}" (${profile.interfaceAlias || profile.name})`)
          .join(", ");
        const commands = inspection.networkCommands ?? [];
        diagnostics.push({
          code: "windows_network_profile",
          severity: "warning",
          message: `Active Windows network profile ${labels} is Public; Windows blocks inbound phone-to-PC connections on Public networks while PC-to-phone transfers can still work.`,
          hint:
            commands.length > 0
              ? "Run this in PowerShell to set the active network to Private (or use Windows Settings > Network & internet > Wi-Fi > Network profile type):"
              : "Open Windows Settings > Network & internet > Wi-Fi > Network profile type and set it to Private.",
          ...(commands.length > 0 ? { commands } : {}),
        });
      } else if (inspection.profilesKnown === false) {
        const reasons = (inspection.unknownReasons ?? []).filter((reason) => /network profile|powershell/i.test(reason));
        diagnostics.push({
          code: "windows_network_profile",
          severity: "info",
          message: `Active Windows network profile is unknown: ${reasons.join("; ") || "PowerShell Get-NetConnectionProfile is unavailable"}`,
          hint: "Check Windows Settings > Network & internet > Wi-Fi > Network profile type manually; set it to Private so phones on the LAN can reach this PC.",
        });
      }
    }
  }

  const vpnInterfaces = interfaces.filter(
    (entry) => !entry.internal && (isVpnInterfaceName(entry.name) || isTailscaleAddress(entry.address)),
  );
  if (vpnInterfaces.length > 0) {
    const names = [...new Set(vpnInterfaces.map((entry) => `${entry.name} ${entry.address}`))].join(", ");
    diagnostics.push({
      code: "vpn_interface",
      severity: "warning",
      message: `VPN/Tailscale interface detected (${names}); multicast/broadcast may be routed away from the phone`,
      hint: "If the phone is on the same Wi-Fi, temporarily route LAN discovery around the VPN or use the Tailscale address with `--tailscale <name>`.",
    });
  }

  if (peers.length === 0) {
    diagnostics.push({
      code: "android_local_network_permission",
      severity: "warning",
      source: "mdns",
      message: "No peers were discovered; the Android app may be missing local-network/Nearby devices permission",
      hint: "Open Android Settings -> Apps -> Clopsie -> Permissions and allow Nearby devices/local network, then open Clopsie Link so the service is active.",
    });
    diagnostics.push({
      code: "link_service_off",
      severity: "warning",
      message: (input.pairedPeerCount ?? 0) > 0
        ? "Paired peers exist but none answered discovery; the Link service may be off or the peer is offline"
        : "The Link service may be off on the phone or PC",
      hint: "Open Clopsie -> Link on the Android device (or enable 'available nearby'), and run `clopsie link listen` on the PC.",
    });
  }

  if (tailscale?.error && tailscale.error.trim().length > 0 && tailscale.skipped !== true) {
    diagnostics.push({
      code: "tailscale_unavailable",
      severity: "info",
      source: "tailscale",
      message: `Tailscale discovery unavailable: ${tailscale.error}`,
      hint: "Install Tailscale and sign in on both devices, or use manual host:port/Tailscale MagicDNS names.",
    });
  }

  if (peers.length === 0) {
    diagnostics.push({
      code: "no_peers",
      severity: "info",
      message: "No Link peers were found by any discovery source",
      hint: "Check the checklist above, or run `clopsie link devices --explain --manual <phone-ip>:47923`.",
    });
  }

  return diagnostics;
}
