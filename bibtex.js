// BibTeX parsing and cleanup. Field values are kept as raw text (delimiters
// included) so untouched fields are emitted exactly as dblp wrote them.

const STOP_WORDS = new Set(['a', 'an', 'the', 'on', 'of', 'for', 'in', 'to', 'and', 'with', 'from', 'by', 'at']);
const MONTH = /^(January|February|March|April|May|June|July|August|September|October|November|December)$/;
const NAME_SUFFIX = 'Jr\\.?|Sr\\.?|II|III|IV';
// Words that belong to the surname they stand before, whatever their case ("Della Monica").
const NAME_PARTICLES = new Set(['de', 'del', 'della', 'di', 'da', 'dos', 'das', 'du', 'van', 'von', 'der', 'den', 'ter', 'le', 'la', 'el', 'al', 'bin', 'ibn', 'ben', 'abu', 'st.', 'san']);
// Letters that have no accent to strip, for citation keys.
const KEY_LETTERS = { 'ß': 'ss', 'ø': 'o', 'Ø': 'O', 'æ': 'ae', 'Æ': 'AE', 'œ': 'oe', 'Œ': 'OE', 'ł': 'l', 'Ł': 'L', 'đ': 'd', 'Đ': 'D', 'ı': 'i' };

// Returns [{ type, key, fields: [{ name, value }], complete }]. `complete` is
// false when the entry could not be read up to its closing brace, in which
// case some of its fields are missing.
function parseBibtex(text) {
  const entries = [];
  const header = /@(\w+)\s*\{\s*([^,\s{}]+)\s*,/g;
  const fieldStart = /[\s,]*([\w-]+)\s*=\s*/y;
  const entryEnd = /[\s,]*\}/y;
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
    entryEnd.lastIndex = i;
    entries.push({ type: h[1], key: h[2], fields, complete: entryEnd.test(text) });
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

// True for one complete {...} or "..." string, as opposed to a number, a
// macro or a # concatenation.
function isSingleString(value) {
  const close = { '{': '}', '"': '"' }[value[0]];
  if (!close) return false;
  for (let i = 1, depth = 0; i < value.length; i++) {
    const c = value[i];
    if (c === close && depth === 0) return i === value.length - 1;
    if (c === '{') depth++;
    else if (c === '}') depth--;
  }
  return false;
}

// Lowercase ASCII letters and digits of `text`: accents dropped, ß -> ss, ø -> o.
function keyPart(text) {
  return text.replace(/[ßøØæÆœŒłŁđĐı]/g, letter => KEY_LETTERS[letter])
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
}

// First author's last name + year + first significant title word, e.g.
// vaswani2017attention. Empty when the name has no Latin letters.
function citationKey(author, year, title) {
  const first = plain(author).split(/ and /i)[0]
    .replace(/ \d+$/, '') // dblp homonym suffix, e.g. "Wei Wang 0001"
    .replace(new RegExp(` (${NAME_SUFFIX})$`), '');
  // The surname's last word, whether the name is "First van Last" or "van Last, First".
  const last = first.split(',')[0].split(' ').pop();
  const name = keyPart(last).replace(/[^a-z]/g, '');
  const word = keyPart(plain(title)).split(/[^a-z0-9]+/).find(w => w && !STOP_WORDS.has(w));
  return name && name + plain(year).replace(/\D/g, '') + (word || '');
}

// Cuts a booktitle right after the first "<Name> <year>" (e.g. "{ICML} 2020"),
// dropping the date and location that dblp appends after it. That point is
// not where the name goes on after the year: a leading tag ("{CCS} '21: ...")
// or a year inside the name ("the IEEE 2025 International Conference ...").
function stripVenueDetails(value) {
  const nameYear = /([^\s,]+)\s+(?:'\d\d|(?:19|20)\d\d)(?!\d)/g;
  let m;
  while ((m = nameYear.exec(value))) {
    const name = m[1].replace(/[{}"]/g, '');
    const nameGoesOn = /^(:|\}*\s+[\p{L}\p{N}{(])/u.test(value.slice(nameYear.lastIndex));
    if (!/^[A-Z]/.test(name) || MONTH.test(name) || nameGoesOn) continue;
    const cut = value.slice(0, nameYear.lastIndex) + value.slice(-1);
    return cut.split('{').length === cut.split('}').length ? cut : value;
  }
  return value;
}

// "Ronald E. Thompson III" -> "Thompson, III, Ronald E." for every name in an
// author or editor value. BibTeX takes the last word as the surname, so the
// form dblp exports prints as "R. E. T. III". The surname is the word before
// the suffix plus any particles in front of it ("van Beethoven", "Della
// Monica"). A surname of two ordinary words cannot be told from a middle name
// unless dblp has tied it ("Garc{\'{\i}}a{ }M{\'{a}}rquez").
function fixNameSuffixes(value) {
  if (!isSingleString(value)) return value;
  const suffix = new RegExp(`^(${NAME_SUFFIX})$`);
  const names = value.slice(1, -1).split(/(\s+and\s+)/); // separators are kept at odd indexes
  return value[0] + names.map((part, i) => {
    // A word may contain brace groups, so a tied surname such as "Della{ }Monica" is one word.
    const words = part.match(/(?:[^\s{}]|\{(?:[^{}]|\{[^{}]*\})*\})+/g) || [];
    const readable = words.join(' ') === part.trim().replace(/\s+/g, ' ');
    if (i % 2 || part.includes(',') || words.length < 3 || !suffix.test(words[words.length - 1]) || !readable) return part;
    let start = words.length - 2; // index of the surname's first word; at least one given name stays in front
    while (start > 1 && (/^\p{Ll}/u.test(words[start - 1]) || NAME_PARTICLES.has(words[start - 1].toLowerCase()))) start--;
    return `${words.slice(start, -1).join(' ')}, ${words[words.length - 1]}, ${words.slice(0, start).join(' ')}`;
  }).join('') + value.slice(-1);
}

// options: { remove: [field names], key, venue, arxiv, dropUrl, keepCase }
function cleanEntry(entry, options) {
  let fields = entry.fields.map(f => ['author', 'editor'].includes(f.name) ? { ...f, value: fixNameSuffixes(f.value) } : { ...f });
  const field = name => fields.find(f => f.name === name);
  let key = entry.key;

  if (options.key && field('author') && field('year') && field('title')) {
    key = citationKey(field('author').value, field('year').value, field('title').value) || entry.key;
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
  if (options.keepCase && field('title') && isSingleString(field('title').value)) {
    // An extra pair of braces stops styles from lowercasing the title.
    const title = field('title');
    title.value = `${title.value[0]}{${title.value.slice(1, -1)}}${title.value.slice(-1)}`;
  }
  fields = fields.filter(f => !options.remove.includes(f.name));
  // Only when a doi is actually kept; entries without one (ePrint, USENIX) keep their url.
  if (options.dropUrl && field('doi') && plain(field('doi').value)) {
    fields = fields.filter(f => f.name !== 'url');
  }
  return { type: entry.type, key, fields };
}

// Cleans all entries. Rewritten citation keys that come out equal within the
// batch get a, b, c... appended, skipping any suffixed key that is already in use.
function cleanEntries(entries, options) {
  const cleaned = entries.map(entry => cleanEntry(entry, options));
  if (!options.key) return cleaned;
  const total = new Map(), next = new Map();
  cleaned.forEach(entry => total.set(entry.key, (total.get(entry.key) || 0) + 1));
  const taken = new Set(total.keys());
  const letters = n => (n >= 26 ? letters(Math.floor(n / 26) - 1) : '') + String.fromCharCode(97 + n % 26); // a..z, aa, ab, ...
  return cleaned.map(entry => {
    if (total.get(entry.key) === 1) return entry;
    let n = next.get(entry.key) || 0, key;
    do { key = entry.key + letters(n++); } while (taken.has(key));
    next.set(entry.key, n);
    taken.add(key);
    return { ...entry, key };
  });
}

// Same layout as dblp: names padded to 12 columns, so multi-line values stay aligned.
function formatEntry(entry) {
  const lines = entry.fields.map(f => `  ${f.name.padEnd(12)} = ${f.value}`);
  return `@${entry.type}{${entry.key},\n${lines.join(',\n')}\n}\n`;
}
