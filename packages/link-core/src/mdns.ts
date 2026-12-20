/** Dependency-free mDNS/DNS-SD codec and `_clopsie-link._tcp` discovery service. */

import { createSocket, type Socket as DgramSocket } from "node:dgram";
import { networkInterfaces } from "node:os";
import type { DiscoveredPeer } from "./discovery.js";
import { LinkError } from "./errors.js";
import { isValidFingerprint, normalizeFingerprint } from "./fingerprint.js";
import { LINK_MDNS_SERVICE, LINK_PROTOCOL_VERSION } from "./protocol.js";
import { hasControlChars, sanitizeDisplayText } from "./text.js";

export const MDNS_MULTICAST_ADDRESS = "224.0.0.251";
export const MDNS_PORT = 5353;

export const DNS_TYPE = {
  A: 1,
  PTR: 12,
  TXT: 16,
  AAAA: 28,
  SRV: 33,
  ANY: 255,
} as const;

export const DNS_CLASS_IN = 1;

export interface DnsQuestion {
  name: string;
  type: number;
  class?: number;
}

export type DnsRecordData =
  | string
  | string[]
  | Uint8Array
  | { priority: number; weight: number; port: number; target: string };

export interface DnsRecord {
  name: string;
  type: number;
  class?: number;
  ttl?: number;
  data: DnsRecordData;
}

export interface DnsMessage {
  id?: number;
  flags?: number;
  questions?: DnsQuestion[];
  answers?: DnsRecord[];
  authorities?: DnsRecord[];
  additionals?: DnsRecord[];
}

function mdnsError(message: string): LinkError {
  return new LinkError("mdns_invalid", message);
}

function encodeDnsName(name: string): Buffer {
  const trimmed = name.replace(/\.$/, "");
  if (trimmed.length === 0) return Buffer.from([0]);
  if (Buffer.byteLength(trimmed, "utf8") > 254) throw mdnsError("DNS name is too long");
  const labels = trimmed.split(".");
  const parts: Buffer[] = [];
  for (const label of labels) {
    const bytes = Buffer.from(label, "utf8");
    if (bytes.length === 0 || bytes.length > 63) throw mdnsError("DNS label must be 1..63 bytes");
    parts.push(Buffer.from([bytes.length]), bytes);
  }
  parts.push(Buffer.from([0]));
  return Buffer.concat(parts);
}

function decodeDnsName(buffer: Buffer, startOffset: number): { name: string; nextOffset: number } {
  const labels: string[] = [];
  let offset = startOffset;
  let nextOffset = -1;
  let jumps = 0;
  let totalLength = 0;
  for (;;) {
    if (offset >= buffer.length) throw mdnsError("truncated DNS name");
    const length = buffer[offset];
    if (length === 0) {
      if (nextOffset < 0) nextOffset = offset + 1;
      break;
    }
    if ((length & 0xc0) === 0xc0) {
      if (offset + 1 >= buffer.length) throw mdnsError("truncated DNS pointer");
      const pointer = ((length & 0x3f) << 8) | buffer[offset + 1];
      if (nextOffset < 0) nextOffset = offset + 2;
      jumps += 1;
      if (jumps > 64) throw mdnsError("DNS name compression loop");
      if (pointer >= buffer.length) throw mdnsError("DNS pointer out of range");
      offset = pointer;
      continue;
    }
    if ((length & 0xc0) !== 0) throw mdnsError("unsupported DNS label type");
    if (offset + 1 + length > buffer.length) throw mdnsError("truncated DNS label");
    const label = buffer.subarray(offset + 1, offset + 1 + length).toString("utf8");
    labels.push(label);
    totalLength += length + 1;
    if (totalLength > 255) throw mdnsError("DNS name is too long");
    offset += 1 + length;
  }
  return { name: labels.join("."), nextOffset };
}

function parseIpv4(address: string): Buffer {
  const parts = address.split(".");
  if (parts.length !== 4) throw mdnsError(`invalid IPv4 address: ${address}`);
  const bytes = parts.map((part) => {
    if (!/^\d+$/.test(part)) throw mdnsError(`invalid IPv4 address: ${address}`);
    const value = Number(part);
    if (value < 0 || value > 255) throw mdnsError(`invalid IPv4 address: ${address}`);
    return value;
  });
  return Buffer.from(bytes);
}

function encodeRecordData(record: DnsRecord): Buffer {
  switch (record.type) {
    case DNS_TYPE.A:
      if (typeof record.data !== "string") throw mdnsError("A record data must be an IPv4 string");
      return parseIpv4(record.data);
    case DNS_TYPE.PTR:
      if (typeof record.data !== "string") throw mdnsError("PTR record data must be a domain name");
      return encodeDnsName(record.data);
    case DNS_TYPE.TXT: {
      if (!Array.isArray(record.data)) throw mdnsError("TXT record data must be an array of strings");
      const strings = record.data.map((entry) => {
        if (typeof entry !== "string") throw mdnsError("TXT strings must be strings");
        const bytes = Buffer.from(entry, "utf8");
        if (bytes.length > 255) throw mdnsError("TXT string exceeds 255 bytes");
        return Buffer.concat([Buffer.from([bytes.length]), bytes]);
      });
      return strings.length > 0 ? Buffer.concat(strings) : Buffer.from([0]);
    }
    case DNS_TYPE.SRV: {
      if (typeof record.data === "string" || Array.isArray(record.data) || record.data instanceof Uint8Array) {
        throw mdnsError("SRV record data must be {priority, weight, port, target}");
      }
      const data = record.data;
      const header = Buffer.allocUnsafe(6);
      header.writeUInt16BE(data.priority, 0);
      header.writeUInt16BE(data.weight, 2);
      header.writeUInt16BE(data.port, 4);
      return Buffer.concat([header, encodeDnsName(data.target)]);
    }
    case DNS_TYPE.AAAA:
      if (!(record.data instanceof Uint8Array)) throw mdnsError("AAAA record data must be 16 bytes");
      if (record.data.length !== 16) throw mdnsError("AAAA record data must be 16 bytes");
      return Buffer.from(record.data);
    default:
      if (record.data instanceof Uint8Array) return Buffer.from(record.data);
      throw mdnsError(`unsupported record type for raw data: ${record.type}`);
  }
}

function encodeQuestion(question: DnsQuestion): Buffer {
  const qclass = question.class ?? DNS_CLASS_IN;
  const tail = Buffer.allocUnsafe(4);
  tail.writeUInt16BE(question.type, 0);
  tail.writeUInt16BE(qclass, 2);
  return Buffer.concat([encodeDnsName(question.name), tail]);
}

function encodeRecord(record: DnsRecord): Buffer {
  const rclass = record.class ?? DNS_CLASS_IN;
  const ttl = record.ttl ?? 120;
  const rdata = encodeRecordData(record);
  const fixed = Buffer.allocUnsafe(10);
  fixed.writeUInt16BE(record.type, 0);
  fixed.writeUInt16BE(rclass, 2);
  fixed.writeUInt32BE(ttl >>> 0, 4);
  fixed.writeUInt16BE(rdata.length, 8);
  return Buffer.concat([encodeDnsName(record.name), fixed, rdata]);
}

export function encodeDnsMessage(message: DnsMessage): Buffer {
  const questions = message.questions ?? [];
  const answers = message.answers ?? [];
  const authorities = message.authorities ?? [];
  const additionals = message.additionals ?? [];
  const header = Buffer.allocUnsafe(12);
  header.writeUInt16BE(message.id ?? 0, 0);
  const defaultFlags = answers.length + authorities.length + additionals.length > 0 ? 0x8400 : 0x0000;
  header.writeUInt16BE(message.flags ?? defaultFlags, 2);
  header.writeUInt16BE(questions.length, 4);
  header.writeUInt16BE(answers.length, 6);
  header.writeUInt16BE(authorities.length, 8);
  header.writeUInt16BE(additionals.length, 10);
  return Buffer.concat([
    header,
    ...questions.map(encodeQuestion),
    ...answers.map(encodeRecord),
    ...authorities.map(encodeRecord),
    ...additionals.map(encodeRecord),
  ]);
}

function decodeRecordData(
  buffer: Buffer,
  type: number,
  start: number,
  length: number,
): { data: DnsRecordData; nextOffset: number } {
  const end = start + length;
  if (end > buffer.length) throw mdnsError("truncated DNS resource record");
  switch (type) {
    case DNS_TYPE.A: {
      if (length !== 4) throw mdnsError("A record must be 4 bytes");
      return { data: `${buffer[start]}.${buffer[start + 1]}.${buffer[start + 2]}.${buffer[start + 3]}`, nextOffset: end };
    }
    case DNS_TYPE.PTR: {
      const { name } = decodeDnsName(buffer, start);
      return { data: name, nextOffset: end };
    }
    case DNS_TYPE.TXT: {
      const strings: string[] = [];
      let offset = start;
      while (offset < end) {
        const stringLength = buffer[offset];
        offset += 1;
        if (offset + stringLength > end) throw mdnsError("truncated TXT string");
        strings.push(buffer.subarray(offset, offset + stringLength).toString("utf8"));
        offset += stringLength;
      }
      return { data: strings, nextOffset: end };
    }
    case DNS_TYPE.SRV: {
      if (length < 7) throw mdnsError("SRV record is too short");
      const priority = buffer.readUInt16BE(start);
      const weight = buffer.readUInt16BE(start + 2);
      const port = buffer.readUInt16BE(start + 4);
      const { name: target } = decodeDnsName(buffer, start + 6);
      return { data: { priority, weight, port, target }, nextOffset: end };
    }
    case DNS_TYPE.AAAA: {
      if (length !== 16) throw mdnsError("AAAA record must be 16 bytes");
      return { data: Buffer.from(buffer.subarray(start, end)), nextOffset: end };
    }
    default:
      return { data: Buffer.from(buffer.subarray(start, end)), nextOffset: end };
  }
}

export function decodeDnsMessage(bytes: Uint8Array): DnsMessage {
  const buffer = Buffer.from(bytes);
  if (buffer.length < 12) throw mdnsError("DNS message shorter than 12-byte header");
  const id = buffer.readUInt16BE(0);
  const flags = buffer.readUInt16BE(2);
  const questionCount = buffer.readUInt16BE(4);
  const answerCount = buffer.readUInt16BE(6);
  const authorityCount = buffer.readUInt16BE(8);
  const additionalCount = buffer.readUInt16BE(10);
  if (questionCount > 512 || answerCount > 512 || authorityCount > 512 || additionalCount > 512) {
    throw mdnsError("DNS section count is unreasonable");
  }
  let offset = 12;
  const questions: DnsQuestion[] = [];
  for (let index = 0; index < questionCount; index += 1) {
    const decoded = decodeDnsName(buffer, offset);
    offset = decoded.nextOffset;
    if (offset + 4 > buffer.length) throw mdnsError("truncated DNS question");
    const type = buffer.readUInt16BE(offset);
    const qclass = buffer.readUInt16BE(offset + 2);
    offset += 4;
    questions.push({ name: decoded.name, type, class: qclass });
  }
  const readSection = (count: number): DnsRecord[] => {
    const records: DnsRecord[] = [];
    for (let index = 0; index < count; index += 1) {
      const decodedName = decodeDnsName(buffer, offset);
      offset = decodedName.nextOffset;
      if (offset + 10 > buffer.length) throw mdnsError("truncated DNS resource record header");
      const type = buffer.readUInt16BE(offset);
      const rclass = buffer.readUInt16BE(offset + 2);
      const ttl = buffer.readUInt32BE(offset + 4);
      const rdlength = buffer.readUInt16BE(offset + 8);
      offset += 10;
      const decoded = decodeRecordData(buffer, type, offset, rdlength);
      records.push({ name: decodedName.name, type, class: rclass, ttl, data: decoded.data });
      offset = decoded.nextOffset;
    }
    return records;
  };
  const answers = readSection(answerCount);
  const authorities = readSection(authorityCount);
  const additionals = readSection(additionalCount);
  return { id, flags, questions, answers, authorities, additionals };
}

export function parseTxtStrings(strings: readonly string[]): Record<string, string> {
  const fields: Record<string, string> = {};
  for (const entry of strings) {
    const separator = entry.indexOf("=");
    if (separator <= 0) continue;
    fields[entry.slice(0, separator)] = entry.slice(separator + 1);
  }
  return fields;
}

export interface MdnsTransportMessageInfo {
  address: string;
  port: number;
}

export interface MdnsTransport {
  start(onMessage: (message: Uint8Array, info: MdnsTransportMessageInfo) => void): Promise<void> | void;
  send(message: Uint8Array, address: string, port: number): Promise<void> | void;
  stop(): Promise<void> | void;
}

/** Default UDP multicast transport on 224.0.0.251:5353 with reuseAddr. */
export class UdpMdnsTransport implements MdnsTransport {
  private socket: DgramSocket | null = null;

  async start(onMessage: (message: Uint8Array, info: MdnsTransportMessageInfo) => void): Promise<void> {
    if (this.socket) return;
    const socket = createSocket({ type: "udp4", reuseAddr: true });
    await new Promise<void>((resolvePromise, rejectPromise) => {
      const onError = (error: Error) => {
        socket.off("listening", onListening);
        try {
          socket.close();
        } catch {
          // ignore close races
        }
        rejectPromise(error);
      };
      const onListening = () => {
        socket.off("error", onError);
        try {
          socket.addMembership(MDNS_MULTICAST_ADDRESS);
          socket.setMulticastTTL(255);
          socket.setMulticastLoopback(true);
        } catch {
          // Multicast membership may be unavailable on restricted interfaces.
        }
        socket.on("error", () => {});
        socket.on("message", (raw, rinfo) => {
          onMessage(raw, { address: rinfo.address, port: rinfo.port });
        });
        resolvePromise();
      };
      socket.once("error", onError);
      socket.once("listening", onListening);
      socket.bind(MDNS_PORT);
    });
    this.socket = socket;
  }

  async send(message: Uint8Array, address: string, port: number): Promise<void> {
    const socket = this.socket;
    if (!socket) throw new LinkError("mdns_not_started", "mDNS transport has not been started");
    await new Promise<void>((resolvePromise, rejectPromise) => {
      socket.send(Buffer.from(message), port, address, (error) => {
        if (error) rejectPromise(error);
        else resolvePromise();
      });
    });
  }

  async stop(): Promise<void> {
    const socket = this.socket;
    this.socket = null;
    if (!socket) return;
    await new Promise<void>((resolvePromise) => {
      try {
        socket.close(() => resolvePromise());
      } catch {
        resolvePromise();
      }
    });
  }
}

export interface MdnsAdvertisement {
  id: string;
  name: string;
  port: number;
  fingerprint: string;
  protocolVersion?: number;
  addresses?: string[];
  hostName?: string;
}

export interface MdnsDiscoveryService {
  discover(options?: { timeoutMs?: number }): Promise<DiscoveredPeer[]>;
  advertise(advertisement: MdnsAdvertisement): Promise<void> | void;
  stop(): Promise<void> | void;
}

export interface MdnsDiscoveryOptions {
  transport?: MdnsTransport;
  service?: string;
  now?: () => number;
}

function normalizeDomain(name: string): string {
  return name.replace(/\.$/, "");
}

function canonical(name: string): string {
  return normalizeDomain(name).toLowerCase();
}

function sanitizeInstanceLabel(name: string): string {
  const cleaned = name
    .replace(/[\u0000-\u001f\u007f.]/g, "-")
    .replace(/\s+/g, " ")
    .trim();
  const fallback = cleaned.length > 0 ? cleaned : "clopsie";
  let bytes = Buffer.from(fallback, "utf8");
  if (bytes.length > 63) bytes = Buffer.from(fallback.slice(0, 40), "utf8");
  return bytes.toString("utf8");
}

function localIPv4Addresses(): string[] {
  const addresses: string[] = [];
  const interfaces = networkInterfaces();
  for (const entries of Object.values(interfaces)) {
    for (const entry of entries ?? []) {
      if (entry.family === "IPv4" && !entry.internal) addresses.push(entry.address);
    }
  }
  return addresses;
}

interface StoredSrv {
  target: string;
  port: number;
  expiresAt: number;
}

interface StoredTxt {
  fields: Record<string, string>;
  expiresAt: number;
}

interface StoredHost {
  address: string;
  expiresAt: number;
}

interface StoredPtr {
  instance: string;
  expiresAt: number;
}

/**
 * Lightweight mDNS browser/responder for `_clopsie-link._tcp`. The transport
 * is injectable so tests and hosts with blocked multicast can supply their
 * own discovery transport; manual host:port endpoints remain the fallback.
 */
export class MdnsDiscovery {
  private readonly transport: MdnsTransport;
  private readonly serviceFqdn: string;
  private readonly now: () => number;
  private started = false;
  private advertisement: MdnsAdvertisement | null = null;
  private readonly srv = new Map<string, StoredSrv>();
  private readonly txt = new Map<string, StoredTxt>();
  private readonly hosts = new Map<string, StoredHost>();
  private readonly ptrs = new Map<string, StoredPtr>();

  constructor(options: MdnsDiscoveryOptions = {}) {
    this.transport = options.transport ?? new UdpMdnsTransport();
    this.serviceFqdn = normalizeDomain(
      options.service && options.service.endsWith(".local") ? options.service : `${options.service ?? LINK_MDNS_SERVICE}.local`,
    );
    this.now = options.now ?? (() => Date.now());
  }

  get service(): string {
    return this.serviceFqdn;
  }

  async start(): Promise<void> {
    if (this.started) return;
    await this.transport.start((message, info) => {
      void this.handleMessage(message, info).catch(() => {});
    });
    this.started = true;
  }

  async stop(): Promise<void> {
    if (!this.started) return;
    this.started = false;
    this.advertisement = null;
    await this.transport.stop();
  }

  async discover(options: { timeoutMs?: number } = {}): Promise<DiscoveredPeer[]> {
    await this.start();
    await this.sendQuery();
    const timeoutMs = options.timeoutMs ?? 1500;
    await new Promise<void>((resolvePromise) => {
      setTimeout(resolvePromise, timeoutMs);
    });
    return this.peers();
  }

  peers(): DiscoveredPeer[] {
    const now = this.now();
    const results: DiscoveredPeer[] = [];
    const seen = new Set<string>();
    for (const [instanceKey, txtEntry] of this.txt) {
      if (txtEntry.expiresAt <= now) continue;
      const srvEntry = this.srv.get(instanceKey);
      if (!srvEntry || srvEntry.expiresAt <= now) continue;
      const fields = txtEntry.fields;
      const id = fields.id;
      const fingerprint = fields.fp;
      if (!id || !fingerprint || !isValidFingerprint(fingerprint)) continue;
      // TXT fields are remote input: reject unusable identities instead of
      // caching or printing control characters, and bound what is displayed.
      if (hasControlChars(id) || id.length > 128) continue;
      const versionValue = fields.v === undefined ? LINK_PROTOCOL_VERSION : Number(fields.v);
      if (!Number.isFinite(versionValue)) continue;
      const hostEntry = this.hosts.get(canonical(srvEntry.target));
      const host =
        hostEntry && hostEntry.expiresAt > now
          ? hostEntry.address
          : normalizeDomain(srvEntry.target).replace(/\.local$/i, "");
      if (!host || hasControlChars(host) || host.length > 255) continue;
      if (srvEntry.port <= 0 || srvEntry.port > 65535) continue;
      const dedupeKey = `${id}\u0000${host}\u0000${srvEntry.port}`;
      if (seen.has(dedupeKey)) continue;
      seen.add(dedupeKey);
      const name = sanitizeDisplayText(fields.name ?? "", 128) || id;
      results.push({
        transport: "lan",
        id,
        name,
        host,
        port: srvEntry.port,
        fingerprint: normalizeFingerprint(fingerprint),
        protocolVersion: versionValue,
        lastSeenAt: now,
        source: "mdns",
        hint: true,
        identityVerified: false,
      });
    }
    results.sort((left, right) => (left.id ?? "").localeCompare(right.id ?? ""));
    return results;
  }

  async advertise(advertisement: MdnsAdvertisement): Promise<void> {
    this.advertisement = {
      ...advertisement,
      fingerprint: normalizeFingerprint(advertisement.fingerprint),
      protocolVersion: advertisement.protocolVersion ?? LINK_PROTOCOL_VERSION,
    };
    await this.start();
    await this.announce();
  }

  async announce(): Promise<void> {
    if (!this.advertisement) return;
    await this.start();
    const records = this.buildAdvertisementRecords(this.advertisement);
    const response = encodeDnsMessage({ flags: 0x8400, answers: records.answers, additionals: records.additionals });
    await this.transport.send(response, MDNS_MULTICAST_ADDRESS, MDNS_PORT);
  }

  private advertisementDetails(advertisement: MdnsAdvertisement) {
    const instanceLabel = sanitizeInstanceLabel(advertisement.name || advertisement.id);
    const instanceFqdn = `${instanceLabel}.${this.serviceFqdn}`;
    const hostLabelRaw = advertisement.hostName ?? `clopsie-${advertisement.id.replace(/[^A-Za-z0-9-]/g, "").slice(0, 8) || "device"}`;
    const hostFqdn = normalizeDomain(hostLabelRaw).endsWith(".local")
      ? normalizeDomain(hostLabelRaw)
      : `${normalizeDomain(hostLabelRaw)}.local`;
    const addresses =
      advertisement.addresses && advertisement.addresses.length > 0
        ? advertisement.addresses
        : localIPv4Addresses();
    return { instanceFqdn, hostFqdn, addresses, proto: advertisement.protocolVersion ?? LINK_PROTOCOL_VERSION };
  }

  private buildAdvertisementRecords(advertisement: MdnsAdvertisement): { answers: DnsRecord[]; additionals: DnsRecord[] } {
    const details = this.advertisementDetails(advertisement);
    const answers: DnsRecord[] = [
      {
        name: this.serviceFqdn,
        type: DNS_TYPE.PTR,
        ttl: 120,
        data: details.instanceFqdn,
      },
      {
        name: details.instanceFqdn,
        type: DNS_TYPE.SRV,
        ttl: 120,
        data: { priority: 0, weight: 0, port: advertisement.port, target: details.hostFqdn },
      },
      {
        name: details.instanceFqdn,
        type: DNS_TYPE.TXT,
        ttl: 120,
        data: [
          `v=${details.proto}`,
          `id=${advertisement.id}`,
          `name=${advertisement.name}`,
          `fp=${normalizeFingerprint(advertisement.fingerprint)}`,
        ],
      },
    ];
    const additionals: DnsRecord[] = details.addresses.map((address) => ({
      name: details.hostFqdn,
      type: DNS_TYPE.A,
      ttl: 120,
      data: address,
    }));
    return { answers, additionals };
  }

  private async sendQuery(): Promise<void> {
    const query = encodeDnsMessage({
      flags: 0x0000,
      questions: [{ name: this.serviceFqdn, type: DNS_TYPE.PTR, class: DNS_CLASS_IN }],
    });
    await this.transport.send(query, MDNS_MULTICAST_ADDRESS, MDNS_PORT);
  }

  private async handleMessage(message: Uint8Array, info: MdnsTransportMessageInfo): Promise<void> {
    let decoded: DnsMessage;
    try {
      decoded = decodeDnsMessage(message);
    } catch {
      return;
    }
    const flags = decoded.flags ?? 0;
    const isResponse = (flags & 0x8000) !== 0;
    if (!isResponse) {
      if (this.advertisement && this.matchesAdvertisement(decoded.questions ?? [])) {
        const records = this.buildAdvertisementRecords(this.advertisement);
        const response = encodeDnsMessage({
          flags: 0x8400,
          questions: [],
          answers: records.answers,
          additionals: records.additionals,
        });
        const legacyUnicast = info.port !== MDNS_PORT;
        await this.transport.send(
          response,
          legacyUnicast ? info.address : MDNS_MULTICAST_ADDRESS,
          legacyUnicast ? info.port : MDNS_PORT,
        );
      }
      return;
    }
    const records = [...(decoded.answers ?? []), ...(decoded.authorities ?? []), ...(decoded.additionals ?? [])];
    for (const record of records) this.consumeRecord(record);
  }

  private matchesAdvertisement(questions: readonly DnsQuestion[]): boolean {
    if (!this.advertisement) return false;
    const details = this.advertisementDetails(this.advertisement);
    const serviceLower = canonical(this.serviceFqdn);
    const instanceLower = canonical(details.instanceFqdn);
    const hostLower = canonical(details.hostFqdn);
    for (const question of questions) {
      const name = canonical(question.name);
      const type = question.type;
      if (name === serviceLower && (type === DNS_TYPE.PTR || type === DNS_TYPE.ANY)) return true;
      if (name === instanceLower && (type === DNS_TYPE.SRV || type === DNS_TYPE.TXT || type === DNS_TYPE.ANY)) return true;
      if (name === hostLower && (type === DNS_TYPE.A || type === DNS_TYPE.ANY)) return true;
    }
    return false;
  }

  private consumeRecord(record: DnsRecord): void {
    const nameKey = canonical(record.name);
    const ttlSeconds = typeof record.ttl === "number" && record.ttl > 0 ? record.ttl : 120;
    const expiresAt = this.now() + ttlSeconds * 1000;
    const suffix = `.${canonical(this.serviceFqdn)}`;
    if (record.type === DNS_TYPE.PTR && nameKey === canonical(this.serviceFqdn) && typeof record.data === "string") {
      const instance = canonical(record.data);
      if (instance.endsWith(suffix)) {
        this.ptrs.set(instance, { instance, expiresAt });
      }
      return;
    }
    if (nameKey.endsWith(suffix)) {
      if (record.type === DNS_TYPE.SRV && typeof record.data === "object" && !Array.isArray(record.data) && !(record.data instanceof Uint8Array)) {
        this.srv.set(nameKey, { target: record.data.target, port: record.data.port, expiresAt });
      } else if (record.type === DNS_TYPE.TXT && Array.isArray(record.data)) {
        this.txt.set(nameKey, { fields: parseTxtStrings(record.data), expiresAt });
      }
      return;
    }
    if (record.type === DNS_TYPE.A && typeof record.data === "string") {
      this.hosts.set(nameKey, { address: record.data, expiresAt });
    }
  }
}
