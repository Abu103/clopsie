/** Typed errors shared across @clopsie/link-core modules. */

export class LinkError extends Error {
  readonly code: string;

  constructor(code: string, message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "LinkError";
    this.code = code;
  }
}

export class ProtocolError extends LinkError {
  constructor(message: string, code = "protocol_error") {
    super(code, message);
    this.name = "ProtocolError";
  }
}

export class PathValidationError extends LinkError {
  constructor(message: string, code = "invalid_path") {
    super(code, message);
    this.name = "PathValidationError";
  }
}

export class PairingError extends LinkError {
  constructor(code: string, message: string) {
    super(code, message);
    this.name = "PairingError";
  }
}

export class TransferError extends LinkError {
  readonly transferId?: string;

  constructor(code: string, message: string, transferId?: string) {
    super(code, message);
    this.name = "TransferError";
    this.transferId = transferId;
  }
}

export class ConnectionError extends LinkError {
  constructor(message: string, code = "connection_error") {
    super(code, message);
    this.name = "ConnectionError";
  }
}
