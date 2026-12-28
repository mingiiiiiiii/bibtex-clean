// dblp lookup through dblp's public SPARQL service. dblp.org itself rejects
// cross-origin requests, so the BibTeX is assembled here from the dblp
// knowledge graph instead of being downloaded.

const DBLP_SPARQL = 'https://sparql.dblp.org/sparql';
const DBLP_PREFIXES = `PREFIX dblp: <https://dblp.org/rdf/schema#>
PREFIX rdfs: <http://www.w3.org/2000/01/rdf-schema#>
PREFIX ql: <http://qlever.cs.uni-freiburg.de/builtin-functions/>
`;

// Characters written as LaTeX commands, in the notation of dblp's export.
// Literal braces become commands too: \{ would still count as a brace when
// BibTeX matches delimiters, so a lone one would break the entry.
const TEX_CHARS = {
  '\\': '{\\textbackslash}', '^': '{\\textasciicircum}', '{': '{\\textbraceleft}', '}': '{\\textbraceright}',
  '&': '{\\&}', '%': '{\\%}', '#': '{\\#}', '_': '{\\_}', '$': '{\\textdollar}',
  '·': '{\\(\\cdot\\)}', 'µ': '{\\(\\mu\\)}', '‰': '{\\textperthousand}',
  'ß': '{\\ss}', 'å': '{\\aa}', 'Å': '{\\AA}', 'ø': '{\\o}', 'Ø': '{\\O}', 'æ': '{\\ae}', 'Æ': '{\\AE}',
  'œ': '{\\oe}', 'Œ': '{\\OE}', 'ł': '{\\l}', 'Ł': '{\\L}', 'ı': '{\\i}',
  // Math symbols frequent in security/crypto titles. dblp's notation for these
  // is unconfirmed; \mathbb needs amssymb.
  'ℤ': '{\\(\\mathbb{Z}\\)}', '𝔽': '{\\(\\mathbb{F}\\)}', 'ℓ': '{\\(\\ell\\)}', '∞': '{\\(\\infty\\)}',
  '×': '{\\(\\times\\)}', '≠': '{\\(\\neq\\)}', '≤': '{\\(\\leq\\)}', '≥': '{\\(\\geq\\)}', '≡': '{\\(\\equiv\\)}',
  '¹': '{\\(^1\\)}', '²': '{\\(^2\\)}', '³': '{\\(^3\\)}', '°': '{\\(^\\circ\\)}',
};
const TEX_CHARS_PATTERN = new RegExp(`[${Object.keys(TEX_CHARS).join('').replace(/[\\\]^-]/g, '\\$&')}]`, 'gu');
// Combining marks (after NFD) -> accent commands.
const TEX_ACCENTS = { '\u0300': '`', '\u0301': "'", '\u0302': '^', '\u0303': '~', '\u0304': '=', '\u0306': 'u', '\u0307': '.', '\u0308': '"', '\u030a': 'r', '\u030b': 'H', '\u030c': 'v', '\u0327': 'c', '\u0328': 'k' };
// Greek letters in Unicode order from alpha (the slot after rho is the final sigma).
const GREEK = 'alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu nu xi o pi rho varsigma sigma tau upsilon phi chi psi omega'.split(' ');

// Runs a query and returns its rows as plain { variable: value } objects.
async function sparql(query) {
  const response = await fetch(`${DBLP_SPARQL}?query=${encodeURIComponent(DBLP_PREFIXES + query)}`,
    { headers: { Accept: 'application/sparql-results+json' } });
  if (!response.ok) throw new Error(`dblp SPARQL: HTTP ${response.status}`);
  const { results } = await response.json();
  return results.bindings.map(row => Object.fromEntries(Object.entries(row).map(([name, cell]) => [name, cell.value])));
}

// Records whose title contains every word of `text`, shortest titles first
// so that an exact title match comes out on top. A word ending in * matches
// any word that starts with it. NFKC undoes the ligatures of text copied from PDFs.
async function searchDblp(text) {
  const words = (text.normalize('NFKC').toLowerCase().match(/[\p{L}\p{N}]+\*?/gu) || []).join(' ');
  if (!words) return [];
  return sparql(`SELECT ?pub ?label ?venue WHERE {
    ?match ql:contains-entity ?title ; ql:contains-word "${words}" .
    ?pub dblp:title ?title ; rdfs:label ?label .
    OPTIONAL { ?pub dblp:publishedIn ?venue }
  } ORDER BY STRLEN(STR(?title)) LIMIT 10`);
}

// The three functions below reproduce the formatting of dblp's BibTeX export.
// Their rules were derived from, and checked against, 1,241 exported entries.

// Escapes LaTeX special characters and writes accented and Greek letters as
// commands, e.g. & -> {\&}, ü -> {\"{u}}, σ -> {\(\sigma\)}. Raw UTF-8 breaks
// BibTeX styles that abbreviate names, and LaTeX rejects raw Greek letters.
function texEscape(text) {
  return text.replace(TEX_CHARS_PATTERN, char => TEX_CHARS[char])
    .replace(/[ΓΔΘΛΞΠΣΥΦΨΩα-ξπ-ω]/g, letter => {
      const code = letter.charCodeAt(0), name = GREEK[(code - 0x391) % 32];
      return `{\\(\\${code < 0x3b1 ? name[0].toUpperCase() + name.slice(1) : name}\\)}`;
    })
    .normalize('NFD')
    .replace(/([a-zA-Z])([\u0300-\u036f])(?![\u0300-\u036f])/g, (all, letter, mark) =>
      TEX_ACCENTS[mark] ? `{\\${TEX_ACCENTS[mark]}{${letter === 'i' ? '\\i' : letter}}}` : all)
    .normalize('NFC');
}

// Escapes a title, venue or publisher name and braces the words BibTeX styles
// must not lowercase: a word that starts with a capital and has only capitals,
// digits and -./+:()&# after it, e.g. {NTT:}, {M1}, {IACR}, {ML-KEM},
// {C{\&}C}, "Adam: {A} Method". Not braced: "5G", "USA,", "LLM?".
function texTitle(text) {
  return text.replace(/\S+/g, (word, index) =>
    /^\(?\p{Lu}[\p{Lu}\p{N}\-.\/+:()&#]*$/u.test(word) && !(index === 0 && word.length === 1)
      ? `{${texEscape(word)}}` : texEscape(word));
}

// Breaks a value at the first space after 65 characters, with dblp's 18-column indent.
function wrapValue(value) {
  return value.replace(/(.{65}\S*)\s+/g, '$1\n' + ' '.repeat(18));
}

// BibTeX text for a dblp record IRI (https://dblp.org/rec/...), with the same
// fields and layout as dblp's own export (timestamp is not available).
// Everything the service returns is treated as untrusted text: it ends up in
// a LaTeX build, so nothing may add commands or unbalance the entry's braces.
async function fetchDblpBibtex(pub) {
  // The IRI is placed inside <...> in the queries and becomes the citation key.
  if (!/^https:\/\/dblp\.org\/rec\/[^\s<>"{}|\\^`,]+$/.test(pub)) throw new Error(`Unexpected record IRI: ${pub}`);
  const [[info], names] = await Promise.all([
    sparql(`SELECT * WHERE {
      VALUES ?pub { <${pub}> }
      ?pub dblp:bibtexType ?type ; dblp:title ?title ; dblp:yearOfPublication ?year .
      OPTIONAL { ?pub dblp:publishedInJournal ?journal }
      OPTIONAL { ?pub dblp:publishedInJournalVolume ?volume }
      OPTIONAL { ?pub dblp:publishedInJournalVolumeIssue ?number }
      OPTIONAL { ?pub dblp:publishedInBook ?book }
      OPTIONAL { ?pub dblp:pagination ?pages }
      OPTIONAL { ?pub dblp:primaryDocumentPage ?url }
      OPTIONAL { ?pub dblp:doi ?doi }
      OPTIONAL { ?pub dblp:publishedBy ?publisher }
      OPTIONAL { ?pub dblp:thesisAcceptedBySchool ?school }
      OPTIONAL {
        ?pub dblp:publishedAsPartOf ?part . ?part dblp:title ?booktitle .
        OPTIONAL { ?part dblp:publishedBy ?partPublisher }
        OPTIONAL { ?part dblp:publishedInSeries ?series }
        OPTIONAL { ?part dblp:publishedInSeriesVolume ?seriesVolume }
      }
    }`),
    // Authors of the record, plus the editors of the proceedings it appeared in.
    sparql(`SELECT ?role ?name WHERE {
      { <${pub}> dblp:hasSignature ?signature . ?signature a ?role . FILTER(?role != dblp:Signature) }
      UNION
      { <${pub}> dblp:publishedAsPartOf/dblp:hasSignature ?signature . BIND(dblp:EditorSignature AS ?role) }
      ?signature dblp:signatureDblpName ?name ; dblp:signatureOrdinal ?ordinal .
    } ORDER BY ?ordinal`),
  ]);

  if (!info) throw new Error(`No bibliographic data for ${pub}`);
  const type = (info.type.split('#')[1] || '').toLowerCase();
  if (!/^[a-z]+$/.test(type)) throw new Error(`Unexpected entry type: ${info.type}`);

  const id = pub.replace('https://dblp.org/rec/', '');
  const people = role => names.filter(n => n.role.endsWith(role))
    .map(n => texEscape(n.name.replace(/ \d{4}$/, '')).replace(/-/g, '{-}')) // drops the homonym suffix ("Jian Sun 0001"); dblp writes Bo{-}Yin
    .join(' and\n' + ' '.repeat(18));
  const text = value => texTitle(value || '');
  const plainText = value => texEscape(value || '');
  // Styles print url and doi verbatim, so these are percent-encoded instead of escaped.
  const link = value => (value || '').replace(/[{}\\\s]/g, char => encodeURIComponent(char));
  const arxiv = info.journal === 'CoRR' && /^abs\/(.+)/.exec(info.volume || '');
  const values = {
    author: people('#AuthorSignature'),
    editor: people('#EditorSignature'),
    title: text(info.title.replace(/\.$/, '')),
    booktitle: text((info.booktitle || info.book || '').replace(/\.$/, '')),
    journal: text(info.journal),
    series: text(info.series),
    volume: plainText(info.volume || info.seriesVolume),
    number: plainText(info.number),
    pages: plainText(info.pages).replace(/-+/g, '--'),
    publisher: text(info.publisher || info.partPublisher),
    school: text(info.school),
    year: plainText(info.year),
    url: link(info.url),
    doi: link(info.doi).replace('https://doi.org/', ''),
    eprinttype: arxiv && 'arXiv',
    eprint: arxiv && plainText(arxiv[1]),
    biburl: `https://dblp.org/rec/${id}.bib`,
    bibsource: 'dblp computer science bibliography, https://dblp.org',
  };
  const fields = Object.entries(values).filter(([, value]) => value).map(([name, value]) => ({ name, value: `{${wrapValue(value)}}` }));
  return formatEntry({ type, key: `DBLP:${id}`, fields });
}
