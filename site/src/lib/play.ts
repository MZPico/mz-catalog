// Where a title is played: its native browser build when meta.yaml names one (`play:`, e.g. BomberNet
// compiled to WebAssembly at /bombernet/: one page, ?lang= gives its own few texts the reader's language),
// else the emulator's page for it in the reader's language. query (e.g. `?file=x.mzf`) only for the emulator.
export function playHref(d: { slug: string; play?: string }, p: (path: string) => string, query = ''): string {
  if (!d.play) return p(`/play/${d.slug}/`) + query;
  const lang = /^\/(cs|de|ja)\//.exec(p('/'))?.[1];
  return d.play + (lang ? `?lang=${lang}` : '');
}
