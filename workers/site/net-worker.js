// The relay's own Worker (BomberNet #115): mz-relay (wrangler.relay.jsonc) and mz-relay-staging
// (wrangler.relay.staging.jsonc). It holds the rooms (the Durable Object class NetRoom, net.js) and
// answers the relay's two paths; it has no route or workers.dev address of its own. The public URLs
// stay where they were: the site Worker (index.js: mzpico.com and staging.mzpico.com /net and
// /net/rooms) and the api-shim (api.mzpico.com/net) hand those requests over unchanged through a
// service binding (RELAY), so CF-Connecting-IP, the User-Agent and the WebSocket upgrade arrive here
// as the client sent them.
//
// Apart: a deploy of a script restarts its Durable Objects and drops their sockets, so the site
// (a new title, a typo) deploys without touching a match. Deploy this only when the relay changes:
// the files workers/site/net* and wrangler.relay*.jsonc (npm run deploy:relay:staging; see README,
// "The relay").
//
//   GET /net         the WebSocket (net.js netUpgrade)
//   GET /net/rooms   the open rooms (net-registry.js netRooms)
import { netUpgrade } from './net.js';
import { netRooms } from './net-registry.js';
import { isBot } from './net-shared.js';

export { NetRoom } from './net.js';

export default {
  async fetch(request, env, ctx) {
    const { pathname } = new URL(request.url);
    if (pathname === '/net') return netUpgrade(request, env, ctx);
    if (pathname === '/net/rooms') return netRooms(request, env, ctx, isBot(request));
    return new Response('not found', { status: 404 });
  },
};
