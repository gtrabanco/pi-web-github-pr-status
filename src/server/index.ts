/**
 * GitHub PR Status — PI WEB server plugin (apiVersion 5).
 *
 * Provides the execFile-backed peer handler that the browser plugin calls
 * for status probes, merge, close, and post-merge actions. No terminals,
 * no scratch files — all execution goes through the host-owned execFile.
 */

import type { PiWebServerPlugin, ServerPluginActivationContextV5, ServerPluginPeerV5 } from "@jmfederico/pi-web/server-plugin-api";
import { createPeerHandler } from "./serverPeer.ts";

const plugin: PiWebServerPlugin = {
  apiVersion: 5,
  name: "GitHub PR Status (server)",
  activate(context: ServerPluginActivationContextV5) {
    context.logger.info("Activating GitHub PR Status server plugin");
    const handler = createPeerHandler({ execFile: context.execFile });
    const peer: ServerPluginPeerV5 = {
      request: async (ctx) => await handler.request(ctx) as never,
    };
    return { peer };
  },
};

export default plugin;
