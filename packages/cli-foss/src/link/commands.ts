import type { LinkCommand } from "../args.js";

export class LinkCoreUnavailableError extends Error {
  constructor(action: LinkCommand["action"]) {
    super(
      `Link core not yet available: @clopsie/link-core does not yet export the high-level Link API needed for \`clopsie link ${action}\`. ` +
        `Arguments were validated; no network, device, or filesystem action was performed.`,
    );
    this.name = "LinkCoreUnavailableError";
  }
}

/**
 * Execute a validated Link command.
 *
 * TODO(clopsie-link-core): issue #3 defines the high-level API in
 * packages/link-core (discover peers, pair, listen, watch, send/pull
 * files/bundles, text, status with chosen transport and reason). When it lands,
 * map its exports here and add the workspace integration; keep protocol logic
 * out of packages/cli-foss.
 */
export async function runLinkCommand(command: LinkCommand): Promise<number> {
  throw new LinkCoreUnavailableError(command.action);
}
