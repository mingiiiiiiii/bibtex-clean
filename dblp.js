// dblp lookup through dblp's public SPARQL service. dblp.org itself rejects
// cross-origin requests, so the BibTeX is assembled here from the dblp
// knowledge graph instead of being downloaded.

const DBLP_SPARQL = 'https://sparql.dblp.org/sparql';
const DBLP_PREFIXES = `PREFIX dblp: <https://dblp.org/rdf/schema#>
PREFIX rdfs: <http://www.w3.org/2000/01/rdf-schema#>
PREFIX ql: <http://qlever.cs.uni-freiburg.de/builtin-functions/>
`;

// Combining marks (after NFD) and letters without a decomposition -> LaTeX.
const TEX_ACCENTS = { '\u0300': '`', '\u0301': "'", '\u0302': '^', '\u0303': '~', '\u0304': '=', '\u0306': 'u', '\u0307': '.', '\u0308': '"', '\u030a': 'r', '\u030b': 'H', '\u030c': 'v', '\u0327': 'c', '\u0328': 'k' };
const TEX_LETTERS = { 'ß': 'ss', 'ø': 'o', 'Ø': 'O', 'æ': 'ae', 'Æ': 'AE', 'œ': 'oe', 'Œ': 'OE', 'ł': 'l', 'Ł': 'L', 'ı': 'i' };

// Runs a query and returns its rows as plain { variable: value } objects.
async function sparql(query) {
  const response = await fetch(`${DBLP_SPARQL}?query=${encodeURIComponent(DBLP_PREFIXES + query)}`,
    { headers: { Accept: 'application/sparql-results+json' } });
  if (!response.ok) throw new Error(`dblp SPARQL: HTTP ${response.status}`);
  const { results } = await response.json();
  return results.bindings.map(row => Object.fromEntries(Object.entries(row).map(([name, cell]) => [name, cell.value])));
}

// Records whose title contains every word of `text`, shortest titles first
// so that an exact title match comes out on top.
async function searchDblp(text) {
  const words = text.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean).join(' ');
  if (!words) return [];
  return sparql(`SELECT ?pub ?label ?venue WHERE {
    ?match ql:contains-entity ?title ; ql:contains-word "${words}" .
    ?pub dblp:title ?title ; rdfs:label ?label .
    OPTIONAL { ?pub dblp:publishedIn ?venue }
  } ORDER BY STRLEN(STR(?title)) LIMIT 10`);
}

// Escapes LaTeX special characters and writes accented letters the way dblp
// does, e.g. ü -> {\"{u}}. Raw UTF-8 breaks BibTeX styles that abbreviate names.
function texEscape(text) {
  return text.normalize('NFD')
    .replace(/[&%#_$]/g, '\\$&')
    .replace(/([a-zA-Z])([\u0300-\u036f])(?![\u0300-\u036f])/g, (all, letter, mark) =>
      TEX_ACCENTS[mark] ? `{\\${TEX_ACCENTS[mark]}{${letter === 'i' ? '\\i' : letter}}}` : all)
    .replace(/[ßøØæÆœŒłŁı]/g, letter => `{\\${TEX_LETTERS[letter]}}`)
    .normalize('NFC');
}

// Braces words that BibTeX styles must not lowercase: acronyms and mixed-case
// names (BERT, ImageNet, 3D) and single capitals inside the title ("Adam: {A} Method").
function protectCapitals(title) {
  return title.replace(/[\p{L}\p{N}]+/gu, (word, index) =>
    /.\p{Lu}/u.test(word) || (index > 0 && /^\p{Lu}$/u.test(word)) ? `{${word}}` : word);
}

// BibTeX text for a dblp record IRI (https://dblp.org/rec/...), with the same
// fields and layout as dblp's own export (timestamp is not available).
async function fetchDblpBibtex(pub) {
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

  const id = pub.replace('https://dblp.org/rec/', '');
  const people = role => names.filter(n => n.role.endsWith(role))
    .map(n => texEscape(n.name.replace(/ \d{4}$/, ''))) // homonym suffix, e.g. "Jian Sun 0001"
    .join(' and\n' + ' '.repeat(18));
  const arxiv = info.journal === 'CoRR' && /^abs\/(.+)/.exec(info.volume || '');
  const values = {
    author: people('#AuthorSignature'),
    editor: people('#EditorSignature'),
    title: texEscape(protectCapitals(info.title.replace(/\.$/, ''))),
    booktitle: texEscape(info.booktitle || info.book || ''),
    journal: texEscape(info.journal || ''),
    series: texEscape(info.series || ''),
    volume: info.volume || info.seriesVolume,
    number: info.number,
    pages: info.pages && info.pages.replace(/-+/g, '--'),
    publisher: texEscape(info.publisher || info.partPublisher || ''),
    year: info.year,
    url: info.url,
    doi: info.doi && info.doi.replace('https://doi.org/', ''),
    eprinttype: arxiv && 'arXiv',
    eprint: arxiv && arxiv[1],
    biburl: `https://dblp.org/rec/${id}.bib`,
    bibsource: 'dblp computer science bibliography, https://dblp.org',
  };
  const fields = Object.entries(values).filter(([, value]) => value).map(([name, value]) => ({ name, value: `{${value}}` }));
  return formatEntry({ type: info.type.split('#')[1].toLowerCase(), key: `DBLP:${id}`, fields });
}
