/** Discovery diagnostics for `link devices --explain` (common LAN/mDNS/firewall failures). */

import { execFile } from "node:child_process";
import type { DiscoveredPeer, DiscoverySource, LocalInterfaceInfo } from "./discovery.js";
import type { DiscoveryDiagnostic, DiscoverySourceResult } from "./ladder.js";
import {
  isTailscaleAddress,
  isVpnInterfaceName,
  listLocalInterfaces,
} from "./network.js";

export interface WindowsFirewallInspection {
  enabled: boolean;
  rulesAllowLink: boolean;
  detail?: string;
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

export async function inspectWindowsFirewall(
  runner: DiagnosticCommandRunner = new NodeDiagnosticCommandRunner(),
): Promise<WindowsFirewallInspection> {
  const state = await runner.run("netsh", ["advfirewall", "show", "allprofiles", "state"], { timeoutMs: 3000 });
  if (state.exitCode !== 0) {
    throw new Error((state.stderr || state.stdout || "netsh failed").trim());
  }
  const onMatches = state.stdout.match(/\bON\b/gi) ?? [];
  const offMatches = state.stdout.match(/\bOFF\b/gi) ?? [];
  const enabled = onMatches.length > 0 && offMatches.length === 0;
  if (!enabled) {
    return { enabled: false, rulesAllowLink: true, detail: "Windows Firewall is off or mixed" };
  }
  const rules = await runner.run("netsh", ["advfirewall", "firewall", "show", "rule", "name=all", "dir=in"], {
    timeoutMs: 4000,
  });
  if (rules.exitCode !== 0) {
    return { enabled: true, rulesAllowLink: false, detail: "could not read inbound firewall rules" };
  }
  const lower = rules.stdout.toLowerCase();
  const allow = /(clopsie|link)/.test(lower) || lower.includes("47923");
  const actionAllow =
    /action\s*:\s*allow/i.test(rules.stdout) || /action\s*:\s*zulassen/i.test(rules.stdout);
  return {
    enabled: true,
    rulesAllowLink: allow && actionAllow,
    detail: allow
      ? "found a Clopsie/47923 rule; verify inbound Action is Allow"
      : "no inbound rule for Clopsie or TCP/UDP 47923",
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
    try {
      if (input.firewall !== undefined) inspection = input.firewall;
      else if (input.firewallCheck) inspection = await input.firewallCheck();
      else inspection = await inspectWindowsFirewall(input.firewallRunner);
    } catch {
      inspection = null;
    }
    if (inspection && inspection.enabled && !inspection.rulesAllowLink) {
      diagnostics.push({
        code: "windows_firewall",
        severity: "warning",
        message: `Windows Firewall is enabled and may block Link: ${inspection.detail ?? "no allow rule for Clopsie or port 47923"}`,
        hint: "Allow Clopsie on Private networks for TCP/UDP 47923 and mDNS UDP 5353, or create an inbound allow rule for Clopsie.",
      });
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
