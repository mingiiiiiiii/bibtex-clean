// BibTeX parsing and cleanup. Field values are kept as raw text (delimiters
// included) so untouched fields are emitted exactly as dblp wrote them.

const STOP_WORDS = new Set(['a', 'an', 'the', 'on', 'of', 'for', 'in', 'to', 'and', 'with', 'from', 'by', 'at']);
const MONTH = /^(January|February|March|April|May|June|July|August|September|October|November|December)$/;

// Returns [{ type, key, fields: [{ name, value }] }].
function parseBibtex(text) {
  const entries = [];
  const header = /@(\w+)\s*\{\s*([^,\s{}]+)\s*,/g;
  const fieldStart = /[\s,]*([\w-]+)\s*=\s*/y;
  let h;
  while ((h = header.exec(text))) {
    const fields = [];
    let i = header.lastIndex;
    for (;;) {
      fieldStart.lastIndex = i;
      const f = fieldStart.exec(text);
      if (!f) break;
      const start = (i = fieldStart.lastIndex);
      // The value ends at the first comma or closing brace outside braces/quotes.
      for (let depth = 0, quoted = false; i < text.length; i++) {
        const c = text[i];
        if (c === '{') depth++;
        else if (c === '}') { if (depth === 0) break; depth--; }
        else if (c === '"' && depth === 0) quoted = !quoted;
        else if (c === ',' && depth === 0 && !quoted) break;
      }
      fields.push({ name: f[1].toLowerCase(), value: text.slice(start, i).trim() });
    }
    entries.push({ type: h[1], key: h[2], fields });
    header.lastIndex = i;
  }
  return entries;
}

// Field value without delimiters, braces, LaTeX commands or line breaks.
function plain(value) {
  // A command name may be followed by a space that belongs to it, as in {\v c}.
  return value.replace(/\\(aa|AA)(?![a-zA-Z])\s*/g, (all, letter) => letter[0]) // {\aa} is å
    .replace(/\\(ss|ae|oe|AE|OE|[oOlLij])(?![a-zA-Z])\s*/g, '$1') // letters written as commands, e.g. {\ss}, {\o}, {\'{\i}}
    .replace(/\\[a-zA-Z]+\s*|\\./g, '').replace(/[{}"]/g, '').replace(/~/g, ' ').replace(/\s+/g, ' ').trim();
}

// First author's last name + year + first significant title word, e.g. vaswani2017attention.
function citationKey(author, year, title) {
  const first = plain(author).split(/ and /i)[0]
    .replace(/ \d+$/, '') // dblp homonym suffix, e.g. "Wei Wang 0001"
    .replace(/ (Jr\.?|Sr\.?|II|III|IV)$/, '');
  const last = first.includes(',') ? first.split(',')[0] : first.split(' ').pop();
  const word = plain(title).normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
    .split(/[^a-z0-9]+/).find(w => w && !STOP_WORDS.has(w));
  return last.normalize('NFD').toLowerCase().replace(/[^a-z]/g, '') + plain(year).replace(/\D/g, '') + (word || '');
}

// Cuts a booktitle right after the first "<Name> <year>" (e.g. "{ICML} 2020"),
// dropping the date and location that dblp appends after it. A leading tag
// such as "{CCS} '21:" is not that point: the conference name comes after it.
function stripVenueDetails(value) {
  const nameYear = /([^\s,]+)\s+(?:'\d\d|(?:19|20)\d\d)(?!\d)/g;
  let m;
  while ((m = nameYear.exec(value))) {
    const name = m[1].replace(/[{}"]/g, '');
    if (!/^[A-Z]/.test(name) || MONTH.test(name) || value[nameYear.lastIndex] === ':') continue;
    const cut = value.slice(0, nameYear.lastIndex) + value.slice(-1);
    return cut.split('{').length === cut.split('}').length ? cut : value;
  }
  return value;
}

// options: { remove: [field names], key, venue, arxiv, dropUrl, keepCase }
function cleanEntry(entry, options) {
  let fields = entry.fields.map(f => ({ ...f }));
  const field = name => fields.find(f => f.name === name);
  let key = entry.key;

  if (options.key && field('author') && field('year') && field('title')) {
    key = citationKey(field('author').value, field('year').value, field('title').value);
  }
  if (options.venue && field('booktitle')) {
    field('booktitle').value = stripVenueDetails(field('booktitle').value);
  }
  if (options.arxiv) {
    // dblp: journal = {CoRR}, volume = {abs/1706.03762}
    const journal = field('journal'), volume = field('volume');
    const id = journal && volume && plain(journal.value) === 'CoRR' && /^abs\/(.+)/.exec(plain(volume.value));
    if (id) {
      journal.value = `{arXiv preprint arXiv:${id[1]}}`;
      // The id is in the journal now; styles that print eprint would repeat it.
      fields = fields.filter(f => f !== volume && f.name !== 'eprint' && f.name !== 'eprinttype');
    }
  }
  if (options.keepCase && field('title')) {
    // An extra pair of braces stops styles from lowercasing the title.
    const title = field('title');
    title.value = `${title.value[0]}{${title.value.slice(1, -1)}}${title.value.slice(-1)}`;
  }
  fields = fields.filter(f => !options.remove.includes(f.name));
  // Only when the doi itself is kept; entries without one (ePrint, USENIX) keep their url.
  if (options.dropUrl && field('doi')) {
    fields = fields.filter(f => f.name !== 'url');
  }
  return { type: entry.type, key, fields };
}

// Cleans all entries. Rewritten citation keys that come out equal within the
// batch get a, b, c... appended.
function cleanEntries(entries, options) {
  const cleaned = entries.map(entry => cleanEntry(entry, options));
  if (!options.key) return cleaned;
  const total = new Map(), used = new Map();
  cleaned.forEach(entry => total.set(entry.key, (total.get(entry.key) || 0) + 1));
  return cleaned.map(entry => {
    if (total.get(entry.key) === 1) return entry;
    const index = used.get(entry.key) || 0;
    used.set(entry.key, index + 1);
    return { ...entry, key: entry.key + String.fromCharCode(97 + index) };
  });
}

// Same layout as dblp: names padded to 12 columns, so multi-line values stay aligned.
function formatEntry(entry) {
  const lines = entry.fields.map(f => `  ${f.name.padEnd(12)} = ${f.value}`);
  return `@${entry.type}{${entry.key},\n${lines.join(',\n')}\n}\n`;
}
