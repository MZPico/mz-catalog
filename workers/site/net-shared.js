// Shared by the two Workers: the relay's (net-worker.js, the files net*) and the site's (metrics.js).
// Here, not in metrics.js, so that the relay's bundle is exactly the files workers/site/net*: a change to
// anything else never needs a relay deploy (and a relay deploy drops every room's sockets, BomberNet #115).

/** Anything that announces itself as automated. Headless renderers (Googlebot's
 * among them) run our JavaScript, so the page's own "I am a browser" is not enough. */
// `bot` only as a crawler names itself (Googlebot/2.1, bingbot/2.0, PetalBot;+..., DuckDuckBot-Https, Slackbot-...),
// never inside a phone's name (CUBOT NOTE 20, CUBOT_POWER Build/..., CUBOT-KINGKONG, ...; Cubot))
export const BOT_UA = /[a-z0-9]bot\/|bot[;+]|duckduckbot|slackbot|crawl|spider|slurp|headless|lighthouse|google|inspectiontool|preview|facebookexternalhit|embedly|python|curl|wget|httpclient|java\/|go-http|axios|node-fetch|scrapy|phantom|puppeteer|playwright|scanner|l9scan|leakix|nuclei|zgrab|masscan|censys|internetmeasurement|expanse|paloalto|elevenlabs|deepseek|xai-|vertexbot|amzn-|netapi|astrion|okhttp|libwww|perl|ruby|dart\/|guzzle|postman|insomnia|apachebench|wpscan/i;
export const isBot = (request) => BOT_UA.test(request.headers.get('User-Agent') ?? '') || !request.headers.get('User-Agent');

/** A query of the account's analytics (the free plan's daily usage): the account's part of the answer. Needs
 * CF_ANALYTICS_TOKEN with Account > Account Analytics > Read, and the var ACCOUNT_ID */
export async function accountGraphql(env, query) {
  const res = await fetch('https://api.cloudflare.com/client/v4/graphql', {
    method: 'POST',
    headers: { Authorization: `Bearer ${env.CF_ANALYTICS_TOKEN}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ query }),
  });
  const data = await res.json();
  if (data.errors?.length) throw new Error(data.errors[0].message);
  const a = data.data?.viewer?.accounts?.[0];
  if (!a) throw new Error('no account in the answer (ACCOUNT_ID, or the token has no Account Analytics)');
  return a;
}
