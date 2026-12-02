/**
 * Extract M&A deal terms from a press release (8-K EX-99, DEFA14A, 425, SC TO-C).
 *
 * Pure function over plain text. Returns null when the document isn't a
 * recognisable public-company acquisition. Every field is best-effort:
 * anything not stated clearly is left null rather than guessed.
 */
import { findBanks } from "../../lib/banks";
import { flatten } from "../text";
import type { Consideration } from "../../lib/types";
import { cleanPartyName, identicalNames, isDescriptionOnly, isPlausibleName, normalizeName, sameCompany, titleCaseCaps, isPlaceholderBuyer } from "./names";

export type PressKind = "announcement" | "update" | "completion" | "termination";

export interface PartyMention {
  name: string;
  ticker: string | null;
  exchange: string | null;
}

export interface ParsedPress {
  kind: PressKind;
  headline: string;
  acquirer: PartyMention;
  target: PartyMention;
  pricePerShare: number | null;
  premiumPct: number | null;
  valueUsd: number | null;
  valueKind: "enterprise" | "equity" | "transaction" | null;
  consideration: Consideration | null;
  acquirerAdvisors: string[];
  targetAdvisors: string[];
  /** The release calls the target privately held (only then may an unlisted target become a deal). */
  privateTarget?: boolean;
  /** The release lists the target on a foreign exchange only ("Logan Energy Corp. ("Logan") (TSXV: LGN)"): out of scope. */
  targetListedAbroad?: boolean;
  /** Merger 8-K: an amendment that lowers the price. */
  priceCut?: boolean;
  /** A target the release quotes over the counter. */
  targetOnOtc?: boolean;
  /** Merger 8-K: the signing date it states ("On February 3, 2026, … entered into …", "As previously announced, on April 26, 2021, …"). */
  signedOn?: string;
  /**
   * The date the document gives for the announcement, when it isn't the filing date: a release's dateline (an exhibit
   * can be filed days later), the release an Item 1.01 8-K says went out, or the announcement a completion refers back to.
   * Never the signing itself, which usually comes a day or a weekend before the release.
   */
  announcedOn?: string;
  /** A completion release's dateline: the closing's day. */
  releasedOn?: string;
  /** A completion's `announcedOn` is its own dateline (signed and closed at once), not a date it refers back to. */
  datedByLine?: boolean;
  /** The buyer already holds part of the company: the share it is buying, or true when no share is stated. */
  buyIn?: number | true;
  /** A completion release calling the deal "previously announced" without saying when: first seen at its closing. */
  announcedEarlier?: boolean;
  /** A closing release that says the purchase was "completed" without saying it was announced before: often it was (E2open / BluJay, May 27). */
  completedWording?: boolean;
  /** Read from a merger 8-K's Item 1.01: terms as the lawyers state them, which a release's headline figures outrank. */
  item101?: boolean;
  /** Terms raised or amended ("Revised Agreement", "First Amendment to the Merger Agreement"): a higher price replaces the first. */
  amended?: boolean;
  /**
   * Merger 8-K, an amendment: the price per share changed but no single new one is stated ("agreed to reduce the per share
   * merger consideration … such that … an amount in cash equal to … $68.00 plus … 0.0682 multiplied by …": Black Knight).
   */
  priceChanged?: boolean;
  /** Merger 8-K, an amendment: "increases the Base Purchase Price from $1,910,000,000 to $1,960,000,000" (Vista Outdoor). */
  valueChange?: { from: number; to: number };
  /** The headline buys a named part of the company ("Meredith Corporation's National Media Group"), beside another buyer's deal for the rest. */
  partOfTarget?: boolean;
  /** Merger 8-K: its Item 1.02 reports an earlier merger agreement ended, so this signing is a new deal, not that one. */
  endsEarlierAgreement?: boolean;
  /** Opens as a results report, with the deal only further down (`opensAsResults`). */
  resultsReport?: boolean;
}

// ---------------------------------------------------------------------------
// Headline & body
// ---------------------------------------------------------------------------

const SKIP_LINE =
  /^(?:ex-?\d|exhibit\b|\d+$|[\w-]+\.html?$|press release|news release|(?:for )?immediate (?:release|distribution)|contacts?:|media contact|investor contact|tsxv?:|nyse|nasdaq|otc|\(?nyse|\(?nasdaq|[a-z]+ \d{1,2},? \d{4}$|\d{4}$|page \d)/i;
const MONTHS = "January|February|March|April|May|June|July|August|September|October|November|December|Jan\\.?|Feb\\.?|Mar\\.?|Apr\\.?|Jun\\.?|Jul\\.?|Aug\\.?|Sept?\\.?|Oct\\.?|Nov\\.?|Dec\\.?";
const DATELINE = new RegExp(`(?:^|\\n)[^\\n]{0,160}?(?:${MONTHS})\\s*,?\\s*\\d{1,2}\\s*,\\s*(?:19|20)\\d{2}\\s*[-–—/]+\\s*`, "i");
const RELEASE_DATELINE = new RegExp(`(?:^|\\n)[^\\n]{0,160}?(?:${MONTHS})\\s*,?\\s*\\d{1,2}\\s*,\\s*(?:19|20)\\d{2}\\s*(?:\\((?:GLOBE\\s*NEWSWIRE|BUSINESS\\s*WIRE|PR\\s*NEWSWIRE|ACCESSWIRE|MARKETWIRE)\\)\\s*)?[-–—/]+\\s*`, "i");
const ANNOUNCED_ON = new RegExp(
  `\\b(?:previously\\s+)?announced\\s+(?:(?:the|its)\\s+(?:acquisition|transaction|merger|deal)\\s+)?on\\s+(?:${MONTHS})\\s*\\d{1,2},\\s*\\d{4}` +
    `|\\bpreviously\\s+announced\\s+that\\s+it\\s+had\\s+entered\\s+into\\s+[^.]{0,100}?\\bon\\s+(?:${MONTHS})\\s*\\d{1,2},\\s*\\d{4}` +
    `|\\bOn\\s+(?:${MONTHS})\\s*\\d{1,2},\\s*\\d{4},\\s+[^.]{0,60}?\\bannounced\\s+(?:a|an|the)\\s+(?:definitive\\s+)?(?:merger\\s+|purchase\\s+)?agreement`,
  "i",
);
// "pursuant to the execution of its previously announced asset purchase agreement on October 30, 2024" (Legacy Education / Contra Costa). Read with `signedOnBefore`.
const AGREEMENT_ANNOUNCED_ON = new RegExp(`\\bpreviously\\s+announced\\s+(?:[^.\\s]+\\s+){0,4}?agreement\\s+on\\s+(?:${MONTHS})\\s*\\d{1,2},\\s*\\d{4}`, "i");
/** Not a closing date in the same words: "completed the acquisition under its previously announced merger agreement on March 1, 2024". */
function signedOnBefore(head: string): string | undefined {
  const m = AGREEMENT_ANNOUNCED_ON.exec(head);
  if (!m || /\b(?:completed|closed|consummated)\b/i.test(head.slice(head.lastIndexOf(". ", m.index) + 1, m.index))) return undefined;
  return isoDateIn(m[0]);
}

/**
 * A completion release saying the deal itself was announced before: a deal word just after the phrase ("its previously announced $970 million all cash
 * acquisition", "previously announced plans on November 19, 2012 to acquire"), the phrase after one ("The transaction, previously announced in November
 * 2025", "the terms previously reported", "A definitive agreement to acquire the bank was previously announced"), "previously announced that it had signed
 * …", "… , previously announced in June", or "as previously announced". Not something else announced earlier: La Rosa's "brings its previously announced La
 * Rosa's Ultimate Plan to Puerto Rico", in the release of a purchase signed and closed at once; offerings, buybacks, refinancings, guidance and webcasts.
 */
const PREVIOUSLY_SAID = "previously[- ](?:announced|disclosed|reported)";
const DEAL_NOUN = "(?:acquisitions?|acquire|mergers?|transactions?|combination|purchases?|sale|deal|agreements?|buyout|arrangement|offer|terms|price|signing|details|completion)";
const SAYS_ANNOUNCED_EARLIER = new RegExp(
  `\\b${PREVIOUSLY_SAID}\\s+(?:\\S+\\s+){0,4}?${DEAL_NOUN}\\b` +
    `|\\b${PREVIOUSLY_SAID}\\s+plans?\\b` +
    `|\\b${PREVIOUSLY_SAID}\\s+(?:on|in)\\s+(?:${MONTHS}|the\\b|last\\b|(?:19|20)\\d{2})` +
    `|\\b${PREVIOUSLY_SAID}\\b[^.]{0,80}?\\bthat\\b[^.]{0,60}?\\b${DEAL_NOUN}\\b` +
    `|\\b${DEAL_NOUN}(?:\\s*\\([^()]{0,40}\\))?,?\\s+${PREVIOUSLY_SAID}\\b` +
    `|\\b${DEAL_NOUN}\\b[^.]{0,120}?\\b(?:was|were|been)\\s+${PREVIOUSLY_SAID}\\b` +
    `|\\bAs\\s+previously\\s+announced\\b` +
    `|\\bAs\\s+previously\\s+(?:disclosed|reported),[^.]{0,60}?\\b(?:${DEAL_NOUN}|acquired|agreed)\\b`,
  "i",
);
/** "has completed its acquisition of BluJay Solutions", "its acquisition of … Cumberland Advisors, Inc. ("Cumberland") was completed on January 1, 2026", in the opening. */
const SAYS_COMPLETED = /\b(?:complet(?:ed|es|ion\s+of)|clos(?:ed|es|ing\s+of)|consummat(?:ed|es|ion\s+of))\s+(?:of\s+)?(?:its|the|their|our)\s+(?:[\w-]+\s+){0,3}?(?:acquisition|purchase|merger)\b|\b(?:acquisition|purchase|merger)\s+of\s+(?:[^.]|(?<=\b(?:Inc|Corp|Co|Ltd|LLC|L\.P|N\.A|Jr|St))\.){0,160}?\b(?:was|were|has\s+been|had\s+been)\s+(?:completed|closed|consummated)\b/i;
function saysCompleted(text: string): boolean {
  const m = SAYS_COMPLETED.exec(flatten(text).slice(0, 1600));
  return !!m && m.index < 1500;
}
/** The phrase in the opening, with room for the deal word after it. */
function saysAnnouncedEarlier(text: string): boolean {
  const m = SAYS_ANNOUNCED_EARLIER.exec(flatten(text).slice(0, 1600));
  return !!m && m.index < 1500;
}
const DATE_IN_TEXT = new RegExp(`(${MONTHS})\\s*,?\\s*(\\d{1,2})\\s*,\\s*((?:19|20)\\d{2})`, "gi");
const MONTH_NUMBER: Record<string, number> = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };
/** The last "Month D, YYYY" in `s` as an ISO date ("Nov. 14, 2025" → "2025-11-14"). */
export function isoDateIn(s: string | undefined): string | undefined {
  const m = s ? [...s.matchAll(DATE_IN_TEXT)].at(-1) : undefined;
  const month = m ? MONTH_NUMBER[m[1].slice(0, 3).toLowerCase()] : undefined;
  if (!m || !month || Number(m[2]) < 1 || Number(m[2]) > 31) return undefined;
  return `${m[3]}-${String(month).padStart(2, "0")}-${m[2].padStart(2, "0")}`;
}

// "SAN FRANCISCO (June 23, 2022)" (NerdWallet / On The Barrelhead), "PRESS RELEASE DATED 09/02/2021" (PGT / Anlin).
// Or the place inside the brackets: "(TYSONS, Va. - October 19, 2026)" (Maximus / Agile Defense).
const PAREN_DATELINE = new RegExp(`(?:^|\\n)[^\\n]{0,160}?\\((?:[^()\\n]{0,40}?[-–—]\\s*)?(?:${MONTHS})\\s*\\d{1,2},\\s*(?:19|20)\\d{2}\\)`, "i");
const NUMERIC_RELEASE_DATE = /\bpress release dated\s+(\d{1,2})\/(\d{1,2})\/((?:19|20)\d{2})\b/i;
/** The days a document's top gives as its own: a dateline, in any of the forms above. */
export function datelinesOf(text: string): string[] {
  const head = text.slice(0, 5000);
  const numeric = NUMERIC_RELEASE_DATE.exec(head);
  return [
    isoDateIn(RELEASE_DATELINE.exec(head)?.[0]),
    isoDateIn(PAREN_DATELINE.exec(head)?.[0]),
    numeric ? `${numeric[3]}-${numeric[1].padStart(2, "0")}-${numeric[2].padStart(2, "0")}` : undefined,
  ].filter((d): d is string => !!d);
}

// SEC cover-page and filing-wrapper lines that precede the actual release in 425 / DEFA14A documents.
const COVER_LINE =
  /securities and exchange commission|washington,? d\.?\s?c\.?|pursuant to rule|filed by|subject company|commission file|schedule 14a|form 8-k|form 425|current report|check the appropriate box|registrant|soliciting material|securities exchange act of 1934|^(?:DEFA14A|425|8-K|SC TO-C|SC14D9C|EX-99[.\d]*)\s+\d+\s+\S+\.html?/i;
/** "(mark one)"-style fragments: all lower-case. */
const LOWERCASE_FRAGMENT = /^\(?[a-z ]+\)?$/;
/** Media / investor contact lines: a phone number or e-mail address, a PR firm or proxy solicitor, "N E W S". */
const CONTACT_LINE =
  /\(?\b\d{3}\)?[\s.-]\d{3}[-.]\d{4}\b|\b[\w.-]+@[\w-]+\.(?:com|net|org)\b|^(?:Sard Verbinnen|Joele Frank|Brunswick Group|Kekst|Abernathy MacGregor|MacKenzie Partners|Innisfree|D\.\s?F\. King|Georgeson|Okapi Partners|FTI Consulting|Finsbury|Gasthalter|Prosek)\b|^(?:[A-Z] ){3,}[A-Z]$|\bcontacts?:?$|^release$/i;
/** Words that make a headline about a deal. */
const DEAL_WORDS = /\b(acquir|acquisition|merger|merge|combin|go private|take (?:the )?company private|going private|to be acquired|sale to)\w*/i;
/** Bullet glyphs, including Symbol-font private-use characters common in EDGAR HTML. */
const BULLET = /^[•●▪■‣⁃·◦*]|^[-–]\s/;

/**
 * Headline = the lines just above the dateline ("CITY, State - Month D, YYYY -"),
 * skipping bullet points and filing boilerplate. Reading backwards from the dateline
 * copes with cover pages, logos and exhibit labels above the release.
 */
export function splitHeadline(text: string): { headline: string; body: string } {
  const dl = DATELINE.exec(text);
  const head = dl ? text.slice(0, dl.index + (dl[0].startsWith("\n") ? 1 : 0)) : text.slice(0, 800);
  const body = flatten(dl ? text.slice(dl.index + dl[0].length) : text);
  const lines = head
    .split(/\n/)
    // A label on the headline's line: "RELEASE Banner Corporation to Acquire …" ("NEWS" as a logo), "Immediate Release …".
    .map((l) => l.replace(/&middot;|·/g, "•").replace(HEADLINE_LABEL, "").trim())
    .filter(Boolean);
  const block = dl ? collectHeadline(lines, lines.length - 1, -1) : collectHeadline(lines, 0, 1);

  // Reading back from the dateline stops at sub-headlines ("Merger Delivers Significant Value …", "Highlights:") when
  // the headline sits further up, and skips across bullets; reading forward without one runs into them. So the first
  // line naming the deal wins: above the block read back, or inside the block read forward. It takes the line above
  // when it can't start a headline itself ("… Enters into a Definitive" / "Agreement to be Acquired by …"), and the
  // lines below only where the headline wraps onto them, never a sub-headline ("… to Acquire Tableau" / "World's #1 CRM").
  const usable = (i: number) => i >= 0 && i < lines.length && !BULLET.test(lines[i]) && !isBoiler(lines[i]) && lines[i].length <= 300;
  const top = lines.findIndex((l, i) => (dl ? i <= block.start : i >= block.start && i <= block.end) && usable(i) && (DEAL_WORDS.test(l) || DEAL_TERMS.test(l)));
  if (top < 0) return { headline: block.text, body };

  const picked = [lines[top]];
  // A deal announced with results: "RealD Inc. Reports Second Quarter … Results" / "Announces agreement to be acquired
  // by Rizvi Traverse" reads as "RealD Inc. Announces agreement to be acquired by Rizvi Traverse".
  const results = /^(?:Announces|Signs|Agrees|Enters|Completes|Reaches)\b/.test(lines[top]) ? RESULTS_LINE.exec([top - 2, top - 1].filter(usable).map((i) => lines[i]).join(" ")) : null;
  if (results) picked.unshift(results[1]);
  else for (let i = top - 1; i >= 0 && top - i <= 2 && usable(i) && (CONTINUES_ABOVE.test(lines[i + 1]) || wraps(lines[i], lines[i + 1])); i--) picked.unshift(lines[i]);
  for (let i = top + 1; picked.length < 3 && usable(i) && wraps(lines[i - 1], lines[i]) && picked.join(" ").length + lines[i].length <= 300; i++) picked.push(lines[i]);
  return { headline: flatten(picked.join(" ")), body };
}

const HEADLINE_LABEL = /^(?:(?:For |FOR )?(?:Immediate|IMMEDIATE) (?:Release|RELEASE|Distribution|DISTRIBUTION)|(?:NEWS |PRESS )?RELEASE):?\s+(?=[A-Z])/;
/** Deal wording that locates a headline without making it one ("Instructure and Thoma Bravo Revise Definitive Agreement"). */
const DEAL_TERMS = /\bdefinitive (?:merger )?agreement|\bmerger agreement|\btender offer\b/i;
/** Lines that can't start a headline: they continue the line above. */
const CONTINUES_ABOVE = /^(?:and|or|of|for|to|with|by|in|at|agreement|definitive|merger|acquisition|combination|transaction|signs|agrees?|enters|announces?|completes?)\b/i;
/** Words that can't start a sub-headline: the headline goes on ("… Enters into Definitive Merger" / "Agreement to be …"). */
const CONTINUES_HEADLINE = /^(?:and|or|of|for|to|by|in|at|agreement|acquired|definitive)\b/i;
/** One adjective before "acquisition of": "EQT Announces Transformative Acquisition of Equitrans Midstream". Not "proposed" (often a hostile bid). */
const DEAL_ADJ = String.raw`(?:(?:transformative|transformational|strategic|accretive|landmark|compelling|all-stock|all-cash)\s+)?`;
/** A headline that announces a new deal. */
const ANNOUNCES_DEAL = new RegExp(
  String.raw`\b(?:to acquire|to be acquired|agree(?:s|ment)? to (?:acquire|merge|combine|be acquired)|announces? (?:the )?${DEAL_ADJ}(?:acquisition|agreement|merger|definitive)|definitive (?:merger )?agreement|to merge|to combine)\b`,
  "i",
);
/** "<Company> Reports / Announces … Results / Earnings". */
const RESULTS_LINE = /^(.{2,80}?)\s+(?:Reports|Announces|Posts|Releases|Delivers)\b.*\b(?:Results|Earnings)\b/i;
const RESULTS_TOP =
  /\b(?:financial report|financial summary|financial results|(?:first|second|third|fourth|q[1-4]|[1-4]q)[- ]?(?:quarter)?\s*(?:(?:and|&)\s+(?:full[- ]year|fiscal(?: year)?|year[- ]end)\s+)?(?:\d{4}\s+)?(?:financial\s+|operating\s+)?(?:results|earnings)|(?:reports?|announces?|posts?|releases?)\s+(?:[\w'’&-]+\s+){0,6}(?:results|earnings))\b/i;
const DEAL_NEAR_TOP = /\b(?:to be acquired|to acquire|acquired by|acquisition of|definitive (?:merger )?agreement|merger agreement|merger with|to merge|to combine)\b/i;
/**
 * A document that opens as a results report and doesn't name a deal up there: Veoneer's "Financial Report July - September
 * 2021 Financial Summary", whose highlights further down mention a merger agreement. Not "IBM Releases First-Quarter
 * Results … Announces strategic acquisition of HashiCorp", which announces it.
 */
export const opensAsResults = (flat: string) => RESULTS_TOP.test(flat.slice(0, 500)) && !DEAL_NEAR_TOP.test(flat.slice(0, 400));
const allCaps = (l: string) => /[A-Z]/.test(l) && !/[a-z]/.test(l);
/** Line `b` carries on the headline of line `a` (one headline wrapped over two lines), not a new sub-headline. */
// (A line ending in a comma goes on when a name follows: "… to Acquire Montney Oil Producer," / "Logan Energy Corp.";
// not a sub-headline: "Optum and LHC Group to Combine," / "Advancing Abilities to Extend Value-Based Care …". So does a
// line of just the business word: "… to Acquire Advanced Technology Distributors" / "Business".)
const wraps = (a: string, b: string) =>
  /^[a-z]/.test(b) ||
  CONTINUES_HEADLINE.test(b) ||
  /\b(?:for|to|of|by|with|and|the|a|an|in|on|into|be|acquire|merge|combine|definitive)$/i.test(a) ||
  (/,$/.test(a) && /^(?![A-Za-z]+ing\b)[A-Z][\w&.'’-]*(?:\s+[A-Z][\w&.'’-]*){0,5}\.?$/.test(b)) ||
  /^(?:Business(?:es)?|Division|Unit|Assets|Operations|Segment|Portfolio)\.?$/i.test(b) ||
  (allCaps(a) && allCaps(b));

const isBoiler = (line: string) =>
  SKIP_LINE.test(line) || COVER_LINE.test(line) || LOWERCASE_FRAGMENT.test(line) || line.length < 6 || (line.length < 120 && CONTACT_LINE.test(line));

/** Up to three headline lines from `lines[from]`, read forward or backward, ending at boilerplate (and, forward, at bullets). */
function collectHeadline(lines: string[], from: number, step: 1 | -1): { start: number; end: number; text: string } {
  const picked: number[] = [];
  let seenBullets = false;
  for (let i = from; i >= 0 && i < lines.length; i += step) {
    const line = lines[i];
    if (BULLET.test(line)) {
      seenBullets = true;
      if (step === 1 && picked.length) break;
      continue;
    }
    if (isBoiler(line)) {
      if (picked.length) break;
      continue;
    }
    // Reading backwards: a long paragraph right above the dateline is body copy, not a headline.
    if (step === -1 && !picked.length && !seenBullets && line.length > 400) continue;
    picked.push(i);
    if (picked.map((j) => lines[j]).join(" ").length > 260 || picked.length >= 3) break;
  }
  picked.sort((a, b) => a - b);
  return { start: picked[0] ?? lines.length, end: picked.at(-1) ?? -1, text: flatten(picked.map((j) => lines[j]).join(" ")) };
}

// ---------------------------------------------------------------------------
// Parties
// ---------------------------------------------------------------------------

// Company names are matched case-sensitively (capitalised words plus a few connectors);
// the surrounding keywords are case-insensitive via (?i:...) groups, which rx() spells out (caseless) so the engine
// never sees the modifier: Node 24 (V8 13.6) gets (?i:...) wrong in capitals and title case, silently, in two ways
// (some alternatives with several optional parts, and every (?i:a|b) compiled once a long run has built many i-flag
// regexes; CLAUDE.md, "Inline (?i:…) groups"). Build every pattern with a (?i:) group through rx().
const SUFFIX = String.raw`,\s(?:Inc|Corp|Ltd|LLC|L\.P|LP|Co|N\.V|S\.A|plc|PLC|Limited|Incorporated)\.?`;
// A slash between letters belongs to a name ("RE/MAX Holdings" was read as "MAX Holdings"; "Quad/Graphics", "Danfoss
// A/S"); not in dates or phone numbers ("11/14/11", "212/355-4449").
// (" plc" in lower case belongs to it: "Janus Henderson Group plc to be Acquired by Trian Fund Management and General Catalyst" read as nothing.)
const NAME = String.raw`(?<![A-Za-z0-9])((?:[a-z]{1,3}(?=[A-Z]))?[A-Z0-9][\w&.'’\-]*(?:/[A-Za-z][\w&.'’\-]*)*(?:${SUFFIX}|\s(?:(?:[a-z]{1,3}(?=[A-Z][a-z]))?[A-Z0-9&][\w&.'’\-]*(?:/[A-Za-z][\w&.'’\-]*)*|of|and|de|du|la|for|the|by|plc))*?)`;
// (A buy-out of the rest of a company is that company: "Ionis Pharmaceuticals to Acquire Remaining Stake in Akcea
// Therapeutics", "ONEOK … to Acquire Remaining Public Stake in ONEOK Partners".)
// ("an? (?:newly formed )?entity …" missed "AN ENTITY CONTROLLED BY" in capitals or title case, so the article and
// "newly formed" are spelled out as alternatives, in the order the quantifiers tried them.)
const LEAD_QUAL = String.raw`(?i:(?:certain )?affiliates? of |entities (?:affiliated with|managed by) |funds? (?:managed|advised) by |an newly formed entity (?:to be )?(?:formed|owned|controlled) by |an entity (?:to be )?(?:formed|owned|controlled) by |a newly formed entity (?:to be )?(?:formed|owned|controlled) by |a entity (?:to be )?(?:formed|owned|controlled) by |an investor group led by |investment funds? (?:managed|advised) by |the remaining (?:public )?(?:stake|interest|ownership interest) in |remaining (?:public )?(?:stake|interest|ownership interest) in |remaining (?:outstanding )?shares of |the )?`;
const STOP = String.raw`(?=['’]s\b|\s*(?:[,;:(]|$)|\.(?!\s+(?:Ltd|Limited)\b)(?:\s|$)|\s(?i:for|in|at|to|from|with|via|and (?:expand|create|strength|accelerat|add|form)|creating|expanding|adding|strengthening|accelerating|valued|forming|through|—|-|–)(?:\b|\s))`;

/** A capitalized word followed by a lowercase one (not a name connector): the start of a sub-headline. */
const SUBHEAD_STOP = String.raw`(?=\s[A-Z][a-z]+\s(?!(?:of|and|de|du|la|for|the|by)\b)(?![a-z]{1,3}[A-Z])[a-z])`;
/** Headline words that follow the target, never part of its name ("… BankWyse Subject to …", "… DBM Global Transaction …"). */
const TAIL_STOP = String.raw`(?=\s(?:Subject|Transaction|Deal|Acquisition|Agreement|Following|Pending|Upon|After|Expanding|Adding|Creating|Strengthening|Establishing|Accelerating|Enhancing|Broadening|Extending|SUBJECT|TRANSACTION|DEAL|ACQUISITION|AGREEMENT|FOLLOWING|PENDING|EXPANDING|ADDING|CREATING|STRENGTHENING|ESTABLISHING|ACCELERATING|ENHANCING|BROADENING|EXTENDING)\b)`;

/**
 * The pattern with each (?i:…) group turned into a plain group with its letters spelled out ("to" → "[tT][oO]"), the
 * same match as the `i` flag gives ASCII letters, so the engine never sees the modifier. Inside a (?i:) group only
 * letters, escapes like \s and \b, and group syntax may stand: anything it can't spell out exactly is refused.
 */
export function caseless(src: string): string {
  let out = "";
  let ci = false;
  const outer: boolean[] = []; // whether each enclosing group is case-insensitive
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (c === "\\") {
      const e = src[i + 1] ?? "";
      if (ci && /[A-Za-z]/.test(e) && !/[bBdDsSwWnrtfv]/.test(e)) throw new Error(`caseless: "\\${e}" inside (?i:…) in ${src}`);
      out += c + e;
      i++;
    } else if (c === "[") {
      let j = i + 1;
      if (src[j] === "^") j++;
      if (src[j] === "]") j++;
      while (j < src.length && src[j] !== "]") j += src[j] === "\\" ? 2 : 1;
      const cls = src.slice(i, j + 1);
      if (ci && /[A-Za-z]/.test(cls.replace(/\\./g, ""))) throw new Error(`caseless: letters in ${cls} inside (?i:…) in ${src}`);
      out += cls;
      i = j;
    } else if (c === "(") {
      outer.push(ci);
      if (src.startsWith("(?i:", i)) {
        ci = true;
        out += "(?:";
        i += 3;
        continue;
      }
      const open = /^\((?:\?(?::|=|!|<=|<!|<[A-Za-z_$][\w$]*>))?/.exec(src.slice(i))![0];
      if (open === "(" && src[i + 1] === "?") throw new Error(`caseless: unknown group ${src.slice(i, i + 6)} in ${src}`);
      out += open;
      i += open.length - 1;
    } else if (c === ")") {
      ci = outer.pop() ?? false;
      out += c;
    } else if (ci && /[A-Za-z]/.test(c)) {
      out += `[${c.toLowerCase()}${c.toUpperCase()}]`;
    } else {
      if (ci && c.charCodeAt(0) > 127 && c.toLowerCase() !== c.toUpperCase()) throw new Error(`caseless: "${c}" inside (?i:…) in ${src}`);
      out += c;
    }
  }
  return out;
}

const rx = (src: string) => new RegExp(caseless(src));

const HEADLINE_PATTERNS: { re: RegExp; roles: ["acq" | "tgt", "acq" | "tgt"] }[] = [
  {
    // Two buyers take the plural verb: "CD&R and McKesson Corporation Sign Agreement to Acquire Option Care Health" (one
    // target, bought jointly), which the "A and B sign" reading below made McKesson the target.
    // The plural forms are separate alternatives on purpose: written "signs? (?:an? )?(?:definitive )?…" inside (?i:…),
    // Node 24's engine failed to match "GENTEX SIGNS DEFINITIVE AGREEMENT TO ACQUIRE" (190 releases lost), and with
    // "(?:an? )?" it still failed "SIGN AN DEFINITIVE AGREEMENT TO", so each article is an alternative of its own.
    re: rx(
      String.raw`^${NAME}\s+(?i:to|will|agrees to|has agreed to|signs (?:a )?definitive (?:merger )?agreement to|enters into (?:a )?definitive (?:merger )?agreement to|announces (?:a )?(?:definitive )?(?:merger )?agreement to|announces (?:plans? )?to|agree to|have agreed to|sign an (?:definitive )?(?:merger )?agreement to|sign a (?:definitive )?(?:merger )?agreement to|sign (?:definitive )?(?:merger )?agreement to|signs agreement to|enter into an (?:definitive )?(?:merger )?agreement to|enter into a (?:definitive )?(?:merger )?agreement to|enter into (?:definitive )?(?:merger )?agreement to|enters into agreement to|announce an (?:definitive )?(?:merger )?agreement to|announce a (?:definitive )?(?:merger )?agreement to|announce (?:definitive )?(?:merger )?agreement to)\s+(?i:acquire)\s+${LEAD_QUAL}${NAME}(?:${STOP}|${SUBHEAD_STOP}|${TAIL_STOP})`,
    ),
    roles: ["acq", "tgt"],
  },
  {
    re: rx(
      String.raw`^${NAME}\s+(?i:to be|agrees to be|enters into (?:a )?definitive (?:merger )?agreement to be|announces (?:a )?(?:definitive )?(?:merger )?agreement to be|signs (?:a )?definitive (?:merger )?agreement to be)\s+(?i:acquired by)\s+${LEAD_QUAL}${NAME}${STOP}`,
    ),
    roles: ["tgt", "acq"],
  },
  {
    re: rx(String.raw`^${NAME}\s+(?i:to go private|to be taken private|agrees to go private)\s+(?i:through|via|in)\s+[^.]{0,80}?\s(?i:by|with)\s+${LEAD_QUAL}${NAME}${STOP}`),
    roles: ["tgt", "acq"],
  },
  { re: rx(String.raw`^${NAME}\s+(?i:completes?|closes|finalizes)\s+(?i:its\s+|the\s+)?(?i:acquisition of)\s+${NAME}(?:${STOP}|${SUBHEAD_STOP}|${TAIL_STOP})`), roles: ["acq", "tgt"] },
  // Private-company deals: "Acme Acquires Widget Co.", "Acme Has Acquired …", "Acme Announces (the) Acquisition of …".
  // (SUBHEAD_STOP also ends the target where a glued-on sub-headline starts: "… Valve Systems Expands flow-control portfolio".)
  {
    // A seller's own release, the buyer after "by": "Avenue Therapeutics Announces Acquisition of Subsidiary Baergic Bio by Axsome
    // Therapeutics" (Axsome buys Baergic; it read as Avenue buying Axsome). Before the next pattern, which would take the seller as buyer.
    re: rx(String.raw`^.{2,90}?\s+(?i:announces? (?:the )?(?:acquisition|sale) of)\s+(?i:(?:its )?(?:(?:majority|wholly)[- ]owned )?subsidiary\s+)?${NAME}\s+(?i:by)\s+${LEAD_QUAL}${NAME}(?:${STOP}|${SUBHEAD_STOP}|${TAIL_STOP})`),
    roles: ["tgt", "acq"],
  },
  {
    // ("TowerBrook and Further Global Announce Acquisition of …": two buyers, one target.)
    re: rx(String.raw`^${NAME}\s+(?i:acquires|has acquired|announces? (?:the |its |their )?${DEAL_ADJ}acquisition of|announces (?:it has|that it has) acquired)\s+${LEAD_QUAL}${NAME}(?:${STOP}|${SUBHEAD_STOP}|${TAIL_STOP})`),
    roles: ["acq", "tgt"],
  },
  {
    re: rx(String.raw`^${NAME}\s+(?i:completes?|closes)\s+(?i:its\s+)?(?i:sale|merger)\s+(?i:to|with)\s+${LEAD_QUAL}${NAME}${STOP}`),
    roles: ["tgt", "acq"],
  },
  {
    re: rx(String.raw`^${NAME}\s+(?i:stockholders|shareholders)\s+(?i:approve)\s+(?i:the\s+)?(?i:proposed\s+)?(?i:acquisition|merger)\s+(?i:by|with)\s+${NAME}${STOP}`),
    roles: ["tgt", "acq"],
  },
  {
    re: rx(String.raw`^${NAME}\s+(?i:announces|enters into|signs)\s+(?i:a\s+)?(?:(?:US)?\$[\d.,]+\s+(?i:billion|million)\s+)?(?i:definitive (?:merger )?agreement with)\s+${LEAD_QUAL}${NAME}${STOP}`),
    roles: ["tgt", "acq"],
  },
];

const SYMMETRIC_HEADLINE = rx(String.raw`^${NAME}\s+(?i:and)\s+${NAME}\s+(?i:to combine|to merge|announce|agree to|enter into|sign)\b`);
// (Or "resulting in Empire becoming a wholly-owned subsidiary of Vivakor": Vivakor's merger with Empire had read backwards.)
const BECOMES_SUBSIDIARY = rx(String.raw`${NAME}\s+(?:(?:will|would)\s+become|becoming)\s+an?\s+(?:(?:direct|indirect)\s+)?wholly[- ]owned\s+subsidiary\s+of\s+${NAME}(?=\s+[a-z]|\s*[,.;(]|$)`);
// (And "Superlatus, Inc. ("Superlatus"), a U.S.-based holding company …, announced today that it has signed a definitive agreement to be
// acquired by TRxADE HEALTH, Inc.", under "Superlatus, Inc. and TRxADE HEALTH, Inc. Sign Definitive Merger Agreement to Create …".)
const AGREED_TO_BE_ACQUIRED = rx(String.raw`\b${NAME}\s+\([^)]{0,120}\)(?:[^.]|\.(?=\S)){0,260}?\bagreement\s+to\s+be\s+acquired\s+by\s+${NAME}`);
const FOUNDER_MERGER = rx(String.raw`^([A-Z][a-z]+\s[A-Z][a-z]+)\s+(?i:and)\s+${NAME}\s+(?i:announce merger with)\s+${NAME}`);

/** "<anything naming the filer> Acquires <target>": the buyer is the filer (see parsePressRelease). */
const FILER_BUYER_HEADLINE = rx(
  String.raw`^(.{2,90}?)\s+(?i:acquires|has acquired|completes (?:the |its )?acquisition of|announces (?:the |its )?${DEAL_ADJ}acquisition of|to acquire|agrees to acquire|announces (?:a )?(?:definitive )?agreement to acquire)\s+${LEAD_QUAL}${NAME}(?:${STOP}|${SUBHEAD_STOP}|${TAIL_STOP})`,
);

const ALL_SHARES = String.raw`(?i:a majority (?:interest|stake) in\s+|all\s+(?:of\s+)?(?:the\s+)?(?:issued\s+and\s+)?(?:outstanding\s+)?(?:shares\s+(?:of\s+(?:common\s+stock\s+of\s+)?)?)?)?`;

const BODY_PATTERNS: { re: RegExp; roles: ["acq" | "tgt", "acq" | "tgt"] }[] = [
  {
    re: rx(String.raw`(?i:under which|pursuant to which|whereby)\s+${LEAD_QUAL}${NAME}\s+(?:\([^)]{0,80}\)\s+)?(?i:will acquire)\s+${ALL_SHARES}${LEAD_QUAL}${NAME}${STOP}`),
    roles: ["acq", "tgt"],
  },
  {
    re: rx(String.raw`${NAME}\s+(?:\([^)]{0,80}\)\s+)?(?i:has agreed to|will) (?i:acquire)\s+${ALL_SHARES}${LEAD_QUAL}${NAME}${STOP}`),
    roles: ["acq", "tgt"],
  },
  {
    re: rx(String.raw`${NAME}\s+\([^)]{0,120}\)[^.]{0,260}?\b(?i:to be acquired by)\s+${LEAD_QUAL}${NAME}${STOP}`),
    roles: ["tgt", "acq"],
  },
  // "...announced today that it has completed the acquisition of Widget Co., a privately held ..."
  {
    re: rx(
      String.raw`${NAME}\s+(?:\([^)]{0,80}\)\s+)?(?i:today\s+)?(?i:announced\s+(?:today\s+)?(?:that\s+)?(?:it\s+|the company\s+)?)?(?i:has|have|today)\s+(?i:completed (?:its |the )?acquisition of|closed (?:its |the )?acquisition of|acquired)\s+${LEAD_QUAL}${NAME}${STOP}`,
    ),
    roles: ["acq", "tgt"],
  },
  // "Vistra Corp. (NYSE: VST) today announced it has executed definitive agreements to acquire Cogentrix Energy"
  {
    re: rx(String.raw`${NAME}\s+(?:\([^)]{0,80}\)\s+)?(?i:today\s+)?(?i:announced\s+(?:today\s+)?(?:that\s+)?(?:it\s+|the company\s+)?)(?i:has|have)\s+(?i:executed)\s+(?i:definitive\s+)?(?i:agreements)\s+(?i:to acquire)\s+${LEAD_QUAL}${NAME}${STOP}`),
    roles: ["acq", "tgt"],
  },
  // "...announced today that BioMarin has entered into a definitive agreement to acquire Amicus for $14.50"
  {
    re: rx(
      String.raw`${NAME}\s+(?:\([^)]{0,80}\)\s+)?(?i:has|have)\s+(?i:entered into|signed)\s+(?i:a\s+|an\s+)?(?i:definitive\s+)?(?i:merger\s+)?(?i:agreement)\s+(?i:to acquire|under which it will acquire|for the acquisition of)\s+${ALL_SHARES}${LEAD_QUAL}${NAME}${STOP}`,
    ),
    roles: ["acq", "tgt"],
  },
];

// A dual listing names the home exchange first or last: "(TSX: SSL; NYSE: SAND)", "(NYSE: SAND; TSX: SSL)".
const TICKER_RE =
  /((?:(?<![A-Za-z0-9])[a-z]{1,3}(?=[A-Z]))?[A-Z](?:[A-Za-z0-9&.,'’\- ]|(?<=[A-Za-z])\/(?=(?!Page\b)[A-Za-z])){1,70}?)\s*\((?:"[^"]*"\)?\s*\()?(?:the\s+)?(?:(?:TSXV|TSX|LSE|ASX|AIM)\s*:\s*[A-Z][A-Z0-9.\-]{0,6}\s*[;,]\s*)?(NYSE American|NYSE Arca|NYSE|NASDAQ|Nasdaq|Cboe|OTCQX|OTCQB|OTC|TSXV|TSX|LSE|ASX)(?:\s+and\s+[A-Za-z]+)?\s*:\s*([A-Z][A-Z0-9.\-]{0,6})(?:\s*[;,]\s*(?:TSXV|TSX|LSE|ASX|AIM)\s*:\s*[A-Z][A-Z0-9.\-]{0,6})?\s*\)/g;

function tickerMentions(text: string): PartyMention[] {
  const out: PartyMention[] = [];
  for (const m of text.matchAll(TICKER_RE)) {
    // Keep only the capitalised run right before the ticker:
    // "Secureworks shareholders, including Dell Technologies" -> "Dell Technologies". ("for the" and "of the" may join it:
    // "Chicken Soup for the Soul Entertainment, Inc. (Nasdaq: CSSE)" had become "Soul Entertainment, Inc.", Redbox.)
    const run = /((?<![A-Za-z0-9])(?:[a-z]{1,3}(?=[A-Z]))?(?:[A-Z0-9&][\w&.'’\-]*(?:\/[A-Za-z][\w&.'’\-]*)*)(?:(?:,\s(?:Inc|Corp|Ltd|LLC|L\.P|Co|N\.V|S\.A|plc)\.?)|\s(?:[A-Z0-9&][\w&.'’\-]*(?:\/[A-Za-z][\w&.'’\-]*)*|of(?:\s+the)?|for\s+the|and|&|de))*)\s*$/.exec(m[1].trim());
    // What a firm's "About" paragraph says it runs is not the firm: "… including management of Blackstone Mortgage Trust
    // (NYSE: BXMT)" gave Blackstone's half of the Extended Stay deal that mortgage REIT's ticker.
    const end = (m.index ?? 0) + m[1].trimEnd().length - (run?.[1].length ?? 0);
    if (/\bmanagement of\s+$/i.test(text.slice(Math.max(0, end - 30), end))) continue;
    const lastSentence = (run?.[1] ?? m[1]).split(/(?<!\b(?:Inc|Corp|Co|Ltd|Bros|Mfg|Intl|Mr|Mrs|Ms|Dr|St|Ft|Mt|L\.P|N\.V|S\.A|[A-Z])|\.[a-z])\.\s+(?=[A-Z])|\.\s+(?=About\s)/).pop()!;
    const name = cleanPartyName(lastSentence.replace(/^(?:About\s+)?(.+?)\s+(?=(?:The\s+)?\1(?:[\s,]|$))/i, "").replace(/^About\s+(?=[A-Z])/i, "").replace(/^(.+?)(,?\s+(?:Inc|Corp|Corporation|Ltd|LLC|plc)\.?)\s+\1$/, "$1$2").replace(/^(?:and|The)\s+(?=[A-Z])/, (s) => (s.startsWith("The") ? s : "")));
    const exchange = m[2].toUpperCase() === "NASDAQ" ? "NASDAQ" : m[2];
    out.push({ name, ticker: m[3].replace(/\.$/, ""), exchange });
  }
  return out;
}

const US_EXCHANGES = new Set(["NYSE", "NASDAQ", "NYSE American", "NYSE Arca", "Cboe", "OTCQX", "OTCQB", "OTC"]);

function withTicker(name: string, all: PartyMention[], other?: string): PartyMention {
  // A listing whose name runs both parties together ("Tamboran Resources and Falcon Oil & Gas Ltd. (TSXV: FO)", "SKF and
  // Kaydon Corporation") belongs to neither alone; "Infinity Property and Casualty Corporation" is one name.
  const mentions = all.filter((m) => {
    const after = m.name.split(/\s+and\s+/).slice(1).join(" and ");
    return !after || /\sand\s/.test(name) || !other || !sameCompany(after, other);
  });
  // A party written as its own ticker ("UWMC Announces Strategic Acquisition of TWO"): the mention listing that ticker
  // carries the name ("UWM Holdings Corporation (NYSE: UWMC)"). Written exactly as the ticker ("Land" is not LAND), and
  // the name starts with the ticker's letter: a mention run can carry page furniture ("About Dell Dell Inc.", "Page 5 …").
  const byTicker = mentions.find(
    (m) => m.ticker === name.trim() && m.name.length > name.length && isPlausibleName(m.name) && !/^(?:About|Page|Links)\b/.test(m.name) && m.name.replace(/^The\s+/, "")[0]?.toUpperCase() === m.ticker?.[0],
  );
  if (byTicker && !mentions.some((m) => sameCompany(m.name, name))) return { name: byTicker.name, ticker: byTicker.ticker, exchange: byTicker.exchange };
  // Two buyers named together ("Blackstone and Starwood Capital Group") have no listing of their own, and a shared first
  // word proves nothing about them, so "Blackstone Mortgage Trust" doesn't count: only a name that one begins with, or that
  // begins with it ("Infinity Property and Casualty Corporation"; also "Blackstone Inc." for the lead buyer).
  let matches = mentions.filter((m) => (/\sand\s/.test(name) ? identicalNames(m.name, name) : sameCompany(m.name, name)));
  // A description in front of the name: "Specialty Insurance Company ProSight Global" is "ProSight Global, Inc.".
  if (!matches.length) {
    const plain = (s: string) =>
      s.toLowerCase().replace(/[^a-z0-9&]+/g, " ").replace(/\b(?:inc|incorporated|corp|corporation|ltd|limited|llc|plc|co|lp)\b/g, " ").replace(/\s+/g, " ").trim();
    const n = plain(name);
    matches = mentions.filter((m) => {
      const core = plain(m.name);
      return core.split(" ").length >= 2 && n.endsWith(` ${core}`);
    });
    if (matches.length) {
      const best = matches.find((m) => m.exchange && US_EXCHANGES.has(m.exchange)) ?? matches[0];
      return { name: best.name, ticker: best.ticker, exchange: best.exchange };
    }
  }
  // Prefer a US listing when a company is dual-listed.
  const best = matches.find((m) => m.exchange && US_EXCHANGES.has(m.exchange)) ?? matches[0];
  if (!best) return { name, ticker: null, exchange: null };
  // The ticker mention carries the legal name ("Rocket Lab Corporation"); the headline
  // may carry a short form ("Rocket Lab") or trailing noise ("Rocket Lab Stockholder").
  const n = normalizeName(name);
  const b = normalizeName(best.name);
  const useMention = best.name.length > 1 && (n.startsWith(b) || b.startsWith(n));
  return { name: useMention ? best.name : name, ticker: best.ticker, exchange: best.exchange };
}

function matchParties(src: string, patterns: typeof HEADLINE_PATTERNS) {
  for (const { re, roles } of patterns) {
    const m = re.exec(src);
    if (!m) continue;
    const a = cleanPartyName(m[1]);
    const b = cleanPartyName(m[2]);
    if (!isPlausibleName(a) || !isPlausibleName(b) || sameCompany(a, b)) continue;
    return roles[0] === "acq" ? { acq: a, tgt: b } : { acq: b, tgt: a };
  }
  return null;
}

/** In a merger-of-equals style headline, the issuer whose shares are handed out is the acquirer. */
function resolveSymmetric(a: string, b: string, body: string) {
  const recv = rx(String.raw`${NAME}\s+(?:shareholders|stockholders)\s+will\s+receive[^.]{0,140}?\bshares?\s+of\s+(?:common stock of\s+)?${NAME}`).exec(body);
  if (recv) {
    const tgt = cleanPartyName(recv[1]);
    const acq = cleanPartyName(recv[2]);
    if (sameCompany(tgt, b) || sameCompany(acq, a)) return { acq: a, tgt: b };
    if (sameCompany(tgt, a) || sameCompany(acq, b)) return { acq: b, tgt: a };
  }
  // "under which TreeHouse Foods will be acquired by Investindustrial": the headline had only "TreeHouse Foods and Investindustrial Announce".
  const sold = rx(String.raw`\b${NAME}\s+(?:will|would)\s+be\s+acquired\s+by\s+${NAME}`).exec(body);
  if (sold) {
    const tgt = cleanPartyName(sold[1]);
    const acq = cleanPartyName(sold[2]);
    if (sameCompany(tgt, b) && sameCompany(acq, a)) return { acq: a, tgt: b };
    if (sameCompany(tgt, a) && sameCompany(acq, b)) return { acq: b, tgt: a };
  }
  // "eDiets.com will become a wholly-owned subsidiary of As Seen On TV Inc.", "Adicet would merge with a wholly-owned subsidiary
  // of resTORbio", "Rentrak will merge into a wholly-owned subsidiary of comScore".
  const sub = rx(String.raw`${NAME}\s+(?:will|would)\s+(?:become\s+an?|merge\s+(?:with\s+and\s+into|with|into)\s+an?)\s+(?:(?:direct|indirect)\s+)?(?:wholly[- ]owned|newly[- ]formed)\s+subsidiary\s+of\s+${NAME}`).exec(body);
  // "Existing stockholders of miRagen, as well as …, will receive newly issued shares of Signal common stock".
  const holders = sub ?? rx(String.raw`(?:shareholders|stockholders)\s+of\s+${NAME}[^.]{0,120}?\bwill\s+receive\s+(?:newly\s+issued\s+)?shares?\s+of\s+${NAME}`).exec(body);
  if (holders) {
    const tgt = cleanPartyName(holders[1]);
    const acq = cleanPartyName(holders[2]);
    if (sameCompany(tgt, b) || sameCompany(acq, a)) return { acq: a, tgt: b };
    if (sameCompany(tgt, a) || sameCompany(acq, b)) return { acq: b, tgt: a };
  }
  return { acq: a, tgt: b };
}

// ---------------------------------------------------------------------------
// Terms
// ---------------------------------------------------------------------------

function termsSection(body: string): string {
  // Stop at the legal boilerplate and at the "About <Company>" profiles, which quote AUM, market sizes
  // and lifetime deal totals ("aggregate transaction value of more than $175 billion").
  const cut = body.search(
    /\b(?:Forward[- ]Looking Statements|Cautionary (?:Note|Statement)|Important Information (?:for|About)|Additional Information and Where|No Offer or Solicitation|Participants in the Solicitation)\b|(?:^|\n|\.\s{1,3})About (?:the )?[A-Z][\w&.'’\- ]{1,60}\n/i,
  );
  return cut > 400 ? body.slice(0, cut) : body;
}

/**
 * Numbers that describe a market, a combined company or a firm's history, not this deal's price. A firm's track record
 * names a count of deals ("376 transactions completed, valued at $212 billion in the year ended March 31, 2020";
 * "80 investments … 200 add-on acquisitions … with a total value of approximately $50 billion"), and a debt buyer's
 * portfolio has a face value ("a face value of over $130 billion"). "Portfolio companies" is a firm's holdings; "Proofpoint,
 * a portfolio company of Thoma Bravo" only describes the buyer, and hid "valued at approximately $6.3 billion". "An
 * enterprise value for the combined companies of approximately $17 billion" is Cabot and Cimarex together, not the price.
 * Nor pay, warrants or the deal's financing: "performance based compensation having a value of approximately $28.9 million"
 * (Navitas), "the Black Scholes value of such warrants", "financed the purchase price using $55 million in new debt".
 * "have completed a transaction in which H&F has acquired At Home" is this deal, not a firm's record.
 */
const NOT_DEAL_VALUE =
  /\b(?:market(?!\s+price|\s+p[a-z]*$)|markets|TAM|industry|pro-forma\s+(?:market\s+value|equity)|sold\s+in\s+(?:\w+\s+)?\d{4}|private placements?|concurrent (?:financing|investment)|(?:silver|gold|metals?|royalty)\s+stream(?:ing)?|streaming\s+(?:agreement|interest|arrangement)|opportunit\w*(?!\s+(?:partners|funds?|capital|investors|advisors|group)\b)|combined (?:compan(?:y|ies)|enterprise|business|entity)|pro forma|since (?:its )?inception|since \d{4}|ha(?:s|ve) (?:managed|invested|completed(?!\s+(?:the|its|their)\s+(?:previously\s+announced\s+)?(?:acquisition|merger|purchase|sale|transaction)|\s+a\s+transaction\s+in\s+which\b)|deployed)|assets under management|AUM|portfolio companies|projected to|expected to reach|forecast|CAGR|annual(?:ized)? revenue|revenues? of|sales of|backlog|in \d{4}|face value|compensation|Black[- ]Scholes|value of (?:such |the )?warrants|(?:financ|fund)(?:ed|ing) the purchase price (?:using|with|through|from)|\d[\d,]* (?:transactions|deals|investments|add-on acquisitions|acquisitions|businesses|companies))\b/i;
// The amount's own sentence only: "… an all-stock transaction valued at $35 billion. The combination will create the
// industry's leading …" (AMD / Xilinx) is a deal value.
const valueContext = (t: string, index: number, length: number) =>
  (t.slice(Math.max(0, index - 90), index).split(/(?<!\b(?:Inc|Corp|Co|Ltd|L\.P|U\.S|No))\.["”]?\s+(?=["“A-Z])|\.["”]?\s+(?=The\s)/).pop() ?? "") +
  t.slice(index, index + length + 50).split(/(?<!\b(?:Inc|Corp|Co|Ltd|L\.P|U\.S|No))\.\s+(?=["“A-Z])/)[0].split(/,\s+and\s+the\s+combined\b|\s+and\s+will\s+(?:create|form)\b|\s+and\s+\d+(?:\.\d+)?%\s+pro\s+forma\b/)[0];
/** ("PIPE" only in capitals: a pipe maker's value is a value.) */
const isNotDealValue = (raw: string) => {
  // (A value stated "before giving effect to the private placement" is the deal's.)
  const s = raw.replace(/\bbefore\s+giving\s+effect\s+to[^.;)]*|\b(?:paid|funded|financed)\s+(?:with|from|through|using)\b[^.;)]*/gi, "");
  return NOT_DEAL_VALUE.test(s) || /\bPIPE\b/.test(s);
};

/** No announced deal has been valued above this (the largest ever were ~$200B). */
export const MAX_DEAL_VALUE = 300e9;

const num = (s: string) => Number(s.replace(/,/g, ""));
const unitMult = (u: string) => (/^b/i.test(u) ? 1e9 : /^t/i.test(u) ? 1e12 : 1e6);

/**
 * Another dollar written with a letter prefix: "C$1.40 per share" (Ovintiv / Logan), "A$", "NT$", "HK$", "R$". The
 * price patterns would read the "$1.40" inside it as US dollars.
 */
export const otherDollar = (t: string, dollarAt: number) => /[A-Z]$/.test(t.slice(Math.max(0, dollarAt - 1), dollarAt)) && !/(?:\bUS|U\.S\.)$/.test(t.slice(Math.max(0, dollarAt - 4), dollarAt));

/**
 * The cash part of a cash-and-shares price, not the price. Cash written before the shares ("the right to receive $26.45
 * in cash, without interest, … (the "Cash Consideration"), and 1.0340 shares": James Hardie / AZEK) or after them in a
 * numbered list ("(i) 0.9693 shares of Class A Common Stock, par value $0.01 per share, of Parent …, and (ii) $96.00 in
 * cash": Fox / Roku). `before` and `after` are the text either side of the amount, within its sentence.
 */
export function isCashLeg(before: string, after: string): boolean {
  // ("$41.75 per share in cash and a fixed exchange ratio of 0.907 shares of Goodyear common stock": Cooper Tire.)
  const shares = String.raw`(?:an?\s+(?:fixed\s+)?exchange\s+ratio\s+of\s+)?(?:one|two|three|\d*\.?\d+(?:\s+of\s+(?:a|an|one))?|a fraction of(?: a| one)?|(?:a|such|that|the)\s+number\s+of)\s+(?:\(the\s[^()]{1,40}\)\s+)?(?:newly\s+issued\s+)?(?:validly\s+issued,?\s+)?(?:fully[- ]paid\s+(?:and\s+)?non-?assessable\s+)?(?:[A-Z][\w&.'’-]*\s+){0,4}(?:(?:class\s+[A-Z]\s+)?common\s+|ordinary\s+)?(?:[Ss]hares?|ADSs?|[Uu]nits?)\b`;
  // The stock leg in dollars: "$68.50 per Share in cash and $16.50 per Share in Class A exchangeable subordinate voting shares".
  const inDollars = String.raw`\$\s?\d[\d.,]*\s+(?:per\s+[Ss]hare\s+)?(?:in|of|worth\s+of)\s+[^;.$]{0,90}?\b(?:[Ss]hares?|[Ss]tock|[Uu]nits?)\b`;
  const sentenceAfter = after.split(/(?<!\b(?:Inc|Corp|Co|Ltd|L\.P|U\.S|No))\.\s+(?=[A-Z])|;/)[0];
  // Not across another amount: "either $12.00 in cash (the "Cash Election"), or a combination of $3.00 in cash … and one
  // Class A Share" (J. Alexander's) is a cash election worth the whole price.
  if (new RegExp(String.raw`^(?:[^;$]{0,220}?[,)]\s*|(?:\s*per\s+\w+)?\s*(?:in\s+cash\s*)?)(?:and|plus|as well as|together with)\s+(?:\([a-zA-Z0-9]{1,4}\)\s+)?(?:${shares}|${inDollars})`).test(sentenceAfter)) return true;
  const sentenceBefore = before.split(/(?<!\b(?:Inc|Corp|Co|Ltd|L\.P|U\.S|No))\.\s+(?=[A-Z(])|;\s/).pop() ?? before;
  return new RegExp(String.raw`(?<![$\d.,]\s?)\b${shares}(?:[^;]){0,260}?\b(?:and|plus)\s+(?:\([a-z0-9]{1,4}\)\s+)?(?:an amount (?:in cash )?equal to\s+)?$`).test(sentenceBefore);
}

/** Holders choose cash or shares: the cash on offer is then worth the whole price. */
const ELECTION = /\belect(?:s|ing|ed)?\s+to\s+receive\b|\b(?:right|permitted|entitled|able|option)\s+to\s+elect\b|\bmay\s+elect\b|\b(?:cash|stock|share|mixed)\s+election\b|\b(?:the|their|its|his or her)\s+election\b|\bthe\s+election\s+of\s+(?:the\s+)?(?:holder|shareholder|stockholder)/i;

/** Offer price per share. Needs buyout context; ignores par values, dividends, EPS and note prices. */
export function extractPrice(raw: string): number | null {
  // "31.50 USD per share" (Angelini / Catalyst).
  const t = raw.replace(/(?<![\d.,$])(\d{1,4}\.\d{2})\s+USD\s+(?=per\b)/g, "USD $1 ");
  const re =
    /(?:(?:US|U\.S\.)?\$|\bUSD\s?)\s?(\d{1,4}(?:,\d{3})*(?:\.\d{1,4})?)\s*(?:in\s+cash\s+)?(?:per|a|\/)\s*(?:(?:[A-Z][\w&.'’\-]*\s(?:\d{1,2}\s)?){0,4})?(?:outstanding\s|issued\s)?(?:common\s|ordinary\s)?share(?:\d\b|\b)/gi;
  let best: { v: number; score: number } | null = null;
  let mixed: boolean | undefined;
  // "The transaction values each TopBuild share at $505" (QXO / TopBuild, a cash-or-stock election): the stated value of
  // each share, whatever its holder elects.
  // Also the company itself at a price per share: "Amended transaction terms value Black Knight at $75 per share" (ICE's
  // revised terms: about $68 in cash and 0.0682 ICE shares).
  const each =
    /\bvalu(?:es|ing|ed)\s+each\s+(?:outstanding\s+)?(?:[A-Z][\w&.'’-]*\s+){0,4}(?:common\s+|ordinary\s+)?share(?:\s+of\s+(?:[A-Z][\w&.'’-]*\s+){1,4}(?:common\s+stock|ordinary\s+shares)?)?\s*\bat\s+(?:approximately\s+|about\s+)?(?:US\$|\$)\s?(\d{1,4}(?:,\d{3})*(?:\.\d{1,4})?)(?!,?\d|\.\d|\s*(?:million|billion))/i.exec(t) ??
    /\bvalu(?:e|es|ing)\s+(?:[A-Z][\w&.'’-]*\s+){1,4}at\s+(?:approximately\s+|about\s+)?(?:US\$|\$)\s?(\d{1,4}(?:\.\d{1,4})?)\s+per\s+(?:[A-Z][\w&.'’-]*\s+)?share\b/.exec(t);
  if (each && !otherDollar(t, each.index! + each[0].lastIndexOf("$"))) {
    const v = num(each[1]);
    // (The company valued at a price per share outranks the legs described after it: "… a mix of approximately $68 per
    // share in cash and stock".)
    if (v >= 0.05 && v < 10_000) best = { v, score: /\beach\b/i.test(each[0]) ? 3 : 5 };
  }
  // "the total $138.23 per-share consideration represents a 44% premium" (Broadcom / VMware, an election of $142.50 in cash or 0.2520 shares).
  if (!best) {
    const stated = /(?:US\$|(?<![A-Za-z])\$)\s?(\d{1,4}(?:,\d{3})*(?:\.\d{1,4})?)\s+per-share\s+(?:merger\s+)?consideration\b/i.exec(t);
    if (stated && !otherDollar(t, stated.index! + stated[0].lastIndexOf("$"))) {
      const v = num(stated[1]);
      if (v >= 0.05 && v < 10_000) best = { v, score: 3 };
    }
  }
  // A cash-or-shares election: "entitled to elect to receive, for each Globalstar share, either $90.00 in cash or 0.3210 shares
  // of Amazon stock". The cash on offer is the price.
  const election = /\belect\b[^.;$]{0,80}?(?:US\$|(?<![A-Za-z])\$)\s?(\d{1,4}(?:,\d{3})*(?:\.\d{1,4})?)\s+(?:per\s+share\s+)?in\s+cash\s+or\s+(?:\d+(?:\.\d+)?|one)\s/i.exec(t);
  if (!best && election && !otherDollar(t, election.index! + election[0].lastIndexOf("$"))) {
    const v = num(election[1]);
    if (v >= 0.05 && v < 10_000) best = { v, score: 1 };
  }
  for (const m of t.matchAll(re)) {
    const v = num(m[1]);
    if (!(v >= 0.05 && v < 10_000)) continue;
    if (otherDollar(t, m.index!)) continue;
    const before = t.slice(Math.max(0, m.index! - 140), m.index!);
    const after = t.slice(m.index! + m[0].length, m.index! + m[0].length + 40);
    // Exclusions only look within the same clause as the amount.
    const clause = before.split(/[.;]\s+(?=[A-Z])/).pop() ?? before;
    // A rival's unsigned price: "Davidson Kempner's proposed purchase price of $5.83 per share" (Vacasa).
    if (/\bproposed\s+(?:purchase\s+|cash\s+)?price\s+of\s+$/i.test(clause)) continue;
    // What the buyer's own shares are counted at: "5 million shares of common stock at a mutually agreed-upon value of $185 per share" (Vistra / Cogentrix).
    if (/\bshares\s+of\s+(?:[\w-]+\s+){0,2}stock\s+at\s+a\s+(?:[\w-]+\s+){0,3}value\s+of\s+$/i.test(clause)) continue;
    // (Nor the buyer's "$28.00 per share reference price" a stock leg is worked out on: CenturyLink / Level 3, $66.50.)
    if (/par value|dividend|distribution|exercise price|conversion price|strike|warrants?|earnings|EPS|FFO|AFFO|net (?:income|loss)|book value|NAV\b|per share data|guidance|outlook|\bbid price\b|\breference price\b/i.test(clause.slice(-70) + after.slice(0, 20))) continue;
    if (/\bpreferred\s+(?:stock|shares?)\b(?!\s+purchase\s+rights)[^.;$]{0,70}?(?:(?:at|for)\s+a\s+(?:combined\s+)?(?:purchase\s+|redemption\s+)?price\s+of|redeem(?:ed|able)\s+for|stated\s+value\s+(?:and\s+liquidation\s+preference\s+)?of|liquidation\s+preference\s+of)\s*(?:approximately\s+)?$/i.test(before)) continue;
    // A CVR or milestone payment ("plus one CVR worth up to $3.50 per share") is not the offer price.
    if (/contingent value right|\bCVRs?\b|milestones?|earn-?out|\bup to\s*$/i.test(clause.slice(-120))) continue;
    // Nor a debenture's conversion price: "the Debenture is convertible at the option of Solitario into Zazu Shares at a
    // price of US$0.22 per Zazu Share".
    if (/\bdebentures?\b|\b(?:convertible|exchangeable)\s+(?:at|into)\b|\bconvertible\s+(?:senior\s+)?(?:notes?|bonds?)\b/i.test(clause)) continue;
    // Nor a buyback in the target's earnings release ("repurchased 0.9 million shares at an average price of $23.04 per
    // share": Beazer, whose offer was $33.50), a share price quoted for reference ("based on Herman Miller's five-day
    // volume weighted average price of $43.94 per share"), a collar bound ("provided that this volume weighted average
    // price is no less than $23.12 per share"; "Sentio stockholders will receive … no less than $14.37 per share" is
    // the offer) or a top-up ("up to an additional $0.55 per share").
    if (/repurchas|buy-?backs?|\bwill\s+sell\b(?:[^.;]|\.(?=\d)){0,60}\bshares\b/i.test(clause.slice(-120))) continue;
    // Nor the price the buyer's own shares are issued at as part of the payment ("the issuance of 111,948 New Common Shares
    // ("Consideration Shares") of $0.001 each at a price of $9.42 per Common Share": PPHC / Tancredi),
    // with or without a count ("Coherus will issue shares of its common stock at a price of $5.2831 per share to acquire all
    // outstanding shares of Surface stock": the price the exchange ratio is worked out from), though never "the issued and
    // outstanding shares … at a price of $21.50" (Darden's tender for Ruth's),
    if (/\b(?:issu(?:e|ed|ance|ing)\s+(?:of\s+)?[\d,.]+\s+(?:million\s+)?(?:new\s+)?(?:[\w-]+\s+){0,2}shares\b|\bwill\s+issue\s+(?:new\s+)?shares\b|\bnewly\s+issued\s+shares\b|\bconsideration\s+shares\b)(?:[^.;]|\.(?=\d)){0,140}\bat\s+(?:a|an)\s+(?:issue\s+)?price\s+of\s*$/i.test(before)) continue;
    // a part of a figure in brackets ("approximately $14.23 - $19.18 per share (including $8.11 per share in cash)": Green
    // Dot's cash, beside an estimated range),
    if (/\(\s*including\s+(?:approximately\s+|about\s+)?$/i.test(before)) continue;
    // and the top of a range written with a dash ("estimated to be approximately $14.23 - $19.18 per share"): an estimate, not
    // the offer.
    if (/\$\s?[\d.,]+\s*[-–—]\s*$/.test(before)) continue;
    // a listing rule, or what someone else pays for new or resold shares.
    // (Each price in a list of the shares sold: "Banc of California will sell approximately (i) 21.8 million shares of its
    // common stock at a purchase price of $12.30 per share and (ii) 10.8 million shares of a new class … at a purchase price
    // of $12.30 per share to the Investors" put the second beyond the clause: PacWest, an all-stock merger.)
    const sentenceBefore = t.slice(Math.max(0, m.index! - 400), m.index!).split(/(?<!\b(?:Inc|Corp|Co|Ltd|L\.P|U\.S|No))\.\s+(?=[A-Z])/).pop() ?? "";
    if (/\bwill\s+sell\s+(?:approximately\s+|about\s+)?(?:\([a-z0-9]{1,4}\)\s+)?[\d,.]+\s+(?:million\s+)?shares\b(?:[^.;]|\.(?=\d))*\bprice\s+of\s*$/i.test(sentenceBefore)) continue;
    if ((/\bPIPE\b/.test(clause) || /\bbid price\b|\bminimum bid\b|\bprivate (?:placement|offering)\b|\bregistered direct\b|\bpublic offering\b|\btarget\s+(?:stock\s+|share\s+)?price\b|\binvestors?\s+(?:will|would|shall)\s+be\s+issued\b|\bpreferred\s+(?:stock|shares?)\s+at\s+a\s+price\s+of\s*$|\bwill\s+sell\b(?:[^.;]|\.(?=\d)){0,120}\bto\b(?:[^.;]|\.(?=\d)){0,100}\bprice\s+of\s*$/i.test(clause))) continue;
    if (/(?:(?:average|closing|trading|market)(?: (?:stock|share|sale|trading))? price(?:\s+(?:on|as of)\s+[^,;$]{3,30}?)?|\bVWAP)(?: of)?(?: approximately| about)?\s*$|\badditional(?:\s+consideration)?,?\s*$/i.test(before)) continue;
    if (/\b(?:less|greater|more|lower|higher) than\s*$/i.test(before) && /\bprice\b|\bVWAP\b/i.test(clause.slice(-120))) continue;
    // Nor the stock leg after the cash: "$68.50 per Share in cash and $16.50 per Share in Class A exchangeable shares" (Triton).
    if (/\bin\s+cash\s+(?:and|plus)\s+(?:\([a-zA-Z0-9]{1,4}\)\s+)?$/i.test(before)) continue;
    // Nor the cash leg of cash and shares: "$3.50 per share in cash as well as 0.14625 Kimberly-Clark shares … for a
    // total consideration … of $21.01 per share" (Kenvue). Cash plus a CVR ("and one contingent value right") is the price.
    const tail = t.slice(m.index! + m[0].length, m.index! + m[0].length + 120);
    if (/^\s*(?:,\s*)?(?:in cash\s*)?(?:,\s*)?(?:and|plus|as well as|together with)\s+(?:\d+(?:\.\d+)?|one|a fraction of(?: a)?)\s+(?:[A-Z][\w&.'’-]*\s+){0,4}(?:common\s+|ordinary\s+)?(?:[Ss]hares?|ADSs?|[Uu]nits?)\b/.test(tail)) continue;
    if (isCashLeg(t.slice(Math.max(0, m.index! - 320), m.index!), t.slice(m.index! + m[0].length, m.index! + m[0].length + 320))) continue;
    // …named as such in a cash-and-shares deal: "the cash consideration of $96.00 per share to be paid by FOX" (Fox's pro
    // forma statements for Roku, a deal of 0.9693 Fox shares and $96.00 in cash).
    // ("the total stock and cash consideration … is $11.35 per share" is the whole price, and so is the cash a holder may
    // elect instead of shares: "stockholders electing to receive cash consideration will receive the cash consideration
    // of $28.00 per share", Bioventus / Misonix.)
    // (A leg after another: "stock consideration of $10.11 per share and cash consideration of $1.12 per share" is no "stock
    // and cash consideration" of a whole: AG Mortgage / WMC.)
    if (/(?<!(?<!\bper\s)\b(?:stock|shares?|equity)\s+(?:and|or|plus)\s+)(?<!\btotal\s+)\bcash\s+(?:consideration|portion|component|payment)\b[^.;$]{0,80}$/i.test(before) && (mixed ??= extractConsideration(t) === "Mixed" && !ELECTION.test(t))) continue;
    // Nor a collar's bound: "LPS stockholders receive a minimum of $15.794 per share in value on the stock portion".
    if (/\b(?:minimum|maximum)\s+(?:of\s+)?$/i.test(before)) continue;
    // Nor the buyer's share price a stock deal is worked out from: "7,692,308 shares (determined as $200 million divided
    // by $26.00 per share)" (Revolution Medicines / EQRx, which read as a $12.7B deal for about $1.07B).
    if (/\bdivided\s+by\s+(?:the\s+)?(?:(?:price|value)\s+of\s+)?$/i.test(before)) continue;
    // Nor the value put on the buyer's own shares issued as payment: "approximately 9 million shares of Smith & Wesson
    // common stock, valued at $13.62 per share (i.e. the volume weighted average price per share of Smith & Wesson
    // common stock …)" (Savage Arms).
    // "IBKC shares valued at approximately $158.29 per Gibraltar common share" values a share of the target.
    const perNamed = /\bper\s+([A-Z][\w&.'’-]*)\s+(?:common\s+|ordinary\s+)?[Ss]hare\b/.exec(m[0]);
    const issued = /\bshares\s+of\s+([^,.;]{1,60}?)\b(?:common\s+(?:stock|shares)|ordinary\s+shares|stock)\s*,?\s*(?:each\s+)?valued\s+at\s+(?:approximately\s+|about\s+)?$/i.exec(before);
    if (issued && !(perNamed && !issued[1].toLowerCase().includes(perNamed[1].toLowerCase()))) continue;
    // "Diana Shares Valued at $2.54 Per Share", "one Diana share valued at $2.54": Genco's own $27.34 is further on.
    const named = /(?<!\beach\s)\b([A-Z][\w&.'’-]*)\s+[Ss]hares?\s+[Vv]alued\s+[Aa]t\s+(?:approximately\s+|about\s+)?$/.exec(before);
    if (named && !(perNamed && perNamed[1].toLowerCase() !== named[1].toLowerCase())) continue;
    // (Not "(representing an approximate 37% premium to the closing share price …)", which describes an offer.)
    if (/^\s*\(\s*(?![^()]*\bpremium\b)(?:(?:i\.e\.,?|being|which (?:is|was|represents)|equal to|representing)\s+(?:the\s+)?[^()]{0,40}?(?:volume[- ]weighted|VWAP|average|closing)|(?:the\s+)?(?:\d+[- ](?:trading[- ]|calendar[- ])?day\s+)?(?:volume[- ]weighted|VWAP))/i.test(tail)) continue;
    // "This represents a $20.40 per share value based on the closing price of CoreWeave Class A common stock as of July 3,
    // 2025" (CoreWeave / Core Scientific): the implied value of each target share. Not one based on an average ("… based on
    // the buyer's 5-day VWAP"), which is not the value at the last close.
    const valueWord = /^\s*(?:implied\s+)?value\b/i.test(after);
    if (valueWord && /^[^.;]{0,120}?\bbased\s+(?:up)?on\s+(?:the\s+)?(?:[\w'’.&-]+\s+){0,4}?(?:\d+[- ](?:trading[- ]|calendar[- ])?day\s+)?(?:volume[- ]weighted|VWAP|average)/i.test(tail)) continue;
    // not the top of a range ("between $3.90 and $4.05 in Cash per Share") nor a dividend ("$1.00 in cash per share pursuant to a one-time special dividend": Delphi).
    if (/\bin\s+cash\s+(?:per|a)\b/i.test(m[0]) && (/\bbetween\s+(?:US)?\$\s?[\d.,]+\s+and\s*$/i.test(before) || /\b(?:dividend|distribution)\b/i.test(tail.slice(0, 80)) || /^[^.;$]{0,60}?\b(?:and|plus)\s+\d+(?:\.\d+)?\s+(?:[A-Z][\w&.'’-]*\s+){0,3}(?:shares|units)\b/.test(tail))) continue;
    // a collar's floor or ceiling on the buyer's price ("subject to a floor of $149.00 per share and a ceiling of $206.94 per share": Boeing / Spirit).
    if (/\b(?:floor|ceiling|cap)\s+of\s*$/i.test(before)) continue;
    let score = valueWord ? 2 : 0;
    // "acquire[d] … for" may run past an abbreviation: "to be acquired by Dream Finders Homes, Inc. for $33.50", and past
    // a description when "for" leads straight to the amount ("will acquire Option Care Health, an independent provider of
    // home and alternate site infusion services, for $32.05 per share").
    if (/receive|for each|in exchange for|purchase price|offer price|offer of|consideration|acquire(?:[^.]|\b(?:Inc|Corp|Co|Ltd|Bros)\.){0,80}\bfor\b|acquire[^.]{0,130}\bfor\s*$|valued at|implies|implied|equal to|equivalent to|price of|at a price/i.test(before)) score += 2;
    if (/^\s*(?:,\s*)?(?:in cash|net to the seller|payable in cash)/i.test(after)) score += 2;
    // "$10.047 in cash per share" (iTeos): the cash wording sits inside the match.
    if (/\bin\s+cash\s+(?:per|a)\b/i.test(m[0])) score += 2;
    // "for $2.08 per share in an all-cash transaction" (Samsung Display / eMagin).
    if (/^\s*(?:,\s*)?in\s+(?:an?\s+)?all[- ]cash\b/i.test(after) && /\b(?:for|at|pay)\s*$/i.test(before) && !/\b(?:unsolicited|competing|rival|superior proposal)\b/i.test(before)) score += 2;
    // "a transaction value of approximately $103 million, or approximately $3.61 per share" (RadNet / iCAD).
    if (/\b(?:transaction|deal|equity|enterprise|aggregate|total)\s+value\s+of\s+(?:approximately\s+|about\s+)?\$\s?[\d.,]+\s*(?:million|billion)\s*,?\s*or\s+(?:approximately\s+|about\s+)?$/i.test(before)) score += 2;
    // "$11.50 per Griffin share2, comprising $7.75 per share in cash plus …" (NorthStar / Griffin-American).
    if (/^\s*,?\s*(?:comprising|comprised\s+of|consisting\s+of|composed\s+of)\b/i.test(after) && !/\bpotential\b/i.test(before.slice(-40)) && !/\bCVRs?\b|contingent|earn-?out|milestone/i.test(tail)) score += 2;
    if (/premium/i.test(after)) score += 1;
    if (score > 0 && (!best || score > best.score)) best = { v, score };
  }
  return best?.v ?? null;
}

/**
 * A premium stated over a high, which is no last close, "unaffected" or not: "a 13% premium to Altair's unaffected all-time
 * high closing price", "33% to Kellanova's unaffected 52-week high", "a 9.5% premium to our all-time peak trading price",
 * "over the Common Stock's 5-year high closing price", "the highest closing price". Only in the premium's own reference:
 * "… closing share price of $52.57 on March 14, 2018 and exceeds Connecticut Water's all-time high price of $69.72", "…
 * closing price of $.97 and is 34% above Magellan's 52-week high" are premiums over the close. ("Peak" in lower case only:
 * Peak Resorts and Jagged Peak are companies, High River a bidder.)
 */
export function isOverAHigh(ctx: string): boolean {
  const own = ctx.split(/\bexceed\w*|[;•·]|,?\s+which\s+(?:was|is)\b|,?\s+and\s+(?:is\s+)?(?:an?\s+)?(?:approximately\s+|about\s+)?\d/i)[0];
  return (
    /52\)?\s*[- ]?\s*(?:weeks?|wk)\b|\bfifty[- ]two\b|\bhighest\b|\ball[- ]\s*time\b|\b(?:record|historic(?:al)?|intra-?day|lifetime|year-to-date|(?:month|year)s?)\s+(?:(?:closing|trading|stock|share|price)\s+)*(?:highs?|peak)\b/i.test(own) ||
    // In lower case: "$4.55/share High level of certainty" runs in from a slide's next line.
    /\b(?:trading|closing|stock|share|price)\s+(?:highs?|peak)\b|\bhigh\s+(?:(?:closing|trading|stock|share)\s+)*price\b|\bhigh\s+of\s+\$|\bpeak\b/.test(own)
  );
}

/**
 * A premium over something other than the market price: a bid ("33.3% to Dell's offer price", "over the $18 offered by
 * Acme"), net asset value, book value, enterprise value. Only as its reference, after the "to" or "over", and read up to any
 * market price the sentence goes on to name: "a 40% premium to the pre-offer closing price", "over the price of CPEX shares on
 * January 7, the day prior to … an unsolicited offer" are over the market; "a 41% premium or approximately 0.85x tangible book
 * value" (Ready Capital / Broadmark) and "the 15.9% premium offered by VICI" (MGM Growth Properties) don't name one.
 */
export function isOverAnotherValue(ctx: string): boolean {
  // "4.8% over $10.35, the price per share of RRD common stock under the Amended Atlas Merger Agreement".
  if (/\bprice\s+per\s+share\b[^.;]{0,80}\bunder\s+the\b[^.;]{0,60}\b(?:merger|agreement|offer)\b/i.test(ctx)) return true;
  const own = ctx.split(/\b(?:closing|close[ds]?|unaffected|last (?:full )?trading|last (?:reported )?sale|(?:market|stock|share|trading)\s+price)\b|(?<!\boffer(?:ed)?\s)\bprice\b(?!\s+offered)/i)[0];
  return /\b(?:to|over|above|on|from)\s+[^;]{0,160}?(?:(?<!pre-)\b(?:offer(?:ed)?|bid|proposal)\b(?!-)|\b(?:original|initial|previous|prior|earlier)\s+(?:(?:\$[\d.,]+|per[- ]share|proposed|announced|signed|merger)\s+){0,3}(?:transaction|merger|deal|agreement|consideration|terms)\b|\b(?:original|initial|previous|prior|earlier)\s+\$[\d.,]+|\bper[- ]share (?:transaction|deal|merger)\b|\bnet asset values?\b|\bNAVs?\b|\b(?:tangible\s+)?book(?:\s+value)?\b|\benterprise value\b|\bliquidation value\b)/i.test(own);
}

/** How surely a premium's own words make it the premium over the last close: "unaffected" and "closing price" for it. */
function premiumScore(ctx: string): number {
  let score = 0;
  if (/unaffected/i.test(ctx)) score += 3;
  if (/closing (?:share |stock )?price|last (?:full )?trading day|close\b|current (?:market |share |stock |trading )?price/i.test(ctx)) score += 2;
  // An average is never the last close, unaffected or not: "a 23.0% premium to TXNM Energy's unaffected 30-day volume
  // weighted average price (VWAP)" (Blackstone / TXNM Energy) netted to zero and passed. Nor is a high (isOverAHigh).
  if (/volume[- ]weighted|VWAP|\d{1,3}[- ](?:trading[- ]|calendar[- ])?day|average|month/i.test(ctx) || isOverAHigh(ctx) || isOverAnotherValue(ctx)) score -= 6;
  return score;
}

export function extractPremium(text: string): number | null {
  // "a premium of approximately 30 percent" (KnowBe4, PROS).
  const t = text.replace(/(\d)\s+per\s?cent\b/gi, "$1%");
  // A figure the release gives over an average somewhere is that average's, however a sub-headline shortens it: "a 30% premium to Citrix's unaffected price" is "30 percent over the Company's unaffected 5-day VWAP".
  const overAverage = new Set([...t.matchAll(/(?:premium of (?:approximately |about )?(\d{1,3}(?:\.\d{1,2})?)\s?%|(\d{1,3}(?:\.\d{1,2})?)\s?% premium)\s+(?:over|to|above)\s+(?:(?!\bclos(?:e|ing)\b|\d\s?%)[^.;]){0,60}?\b(?:VWAP|volume[- ]weighted|\d{1,3}[- ](?:trading[- ]|calendar[- ])?day\b)/gi)].map((x) => Number(x[1] ?? x[2])));
  const found: { v: number; score: number; i: number }[] = [];
  const re = /(?:premium of (?:approximately |about |roughly |nearly |over |more than )?(\d{1,3}(?:\.\d{1,2})?)\s?%|(\d{1,3}(?:\.\d{1,2})?)\s?% premium)/gi;
  // With contingent value rights, the premium of "the total transaction value" counts them at their most: "The total
  // transaction value represents … a premium of 21% to Lantheus' unaffected closing price" (Curium / Lantheus: $102.50 in
  // cash plus CVRs of up to $12.00). The price kept is the cash, so that is not its premium.
  const cvr = /contingent value rights?|\bCVRs?\b/i.test(t);
  for (const m of t.matchAll(re)) {
    const v = Number(m[1] ?? m[2]);
    if (!(v > 0 && v < 500)) continue;
    // Only this premium's own clause: stop at the next "premium" or the end of the sentence, a quote's too ("… prior to the
    // public disclosure of Ramius' unsolicited proposal. "For more than two months, …": Cypress Bioscience).
    const raw = t.slice(m.index!, m.index! + 220);
    const stop = /\bpremium\b|\.\s+(?=["“]?[A-Z])/gi;
    stop.lastIndex = m[0].length;
    const ctx = raw.slice(0, stop.exec(raw)?.index ?? raw.length);
    const before = t.slice(Math.max(0, m.index! - 120), m.index!);
    // (Also a warrant's exercise price, named as such: "each with an exercise price of $15.375 per share, a 25% premium to the
    // price paid on common stock", PacWest's investors.)
    if (/conversion|convertible|notes?\b|exchangeable|exchange price|warrant|exercise price/i.test(before + ctx.slice(0, 80))) continue;
    // …or over what investors paid ("a 100% premium to the price paid on common stock"): no market price.
    if (/^[^.;]{0,40}?\b(?:to|over|above)\s+the\s+(?:price\s+paid|(?:issue|offering|subscription|exercise)\s+price)\b/i.test(ctx.slice(m[0].length))) continue;
    // "Core deposit premium of 18.2%", "deposits were acquired at a premium of approximately 1.6%", "Tangible book value premium
    // of 185%": what a bank pays over its deposits or book.
    if (/\b(?:deposits?\b[^.]{0,40}|book(?:\s+value)?\s+|NAV\s+)$/i.test(before)) continue;
    if (cvr) {
      const sentence = t.slice(Math.max(0, m.index! - 300), m.index!).split(/(?<!\b(?:Inc|Corp|Co|Ltd|L\.P|U\.S|No))\.\s+(?=[A-Z"“])|[•·]\s/).pop() ?? "";
      if (/\btotal\s+(?:(?:transaction|deal|per[- ]share|potential|merger)\s+)?(?:value|consideration)\b|\bincluding\s+(?:the\s+)?(?:CVRs?|contingent)|\binclusive\s+of\b|\bup\s+to\b/i.test(sentence)) continue;
    }
    // "a premium of 19.8% to TopBuild's 60-day volume-weighted average price and 23.1% to TopBuild's closing price on
    // Friday, April 17, 2026" (QXO / TopBuild): each figure has its own reference. Only when the first names its own
    // ("a premium of 30% and 35% to the 30- and 60-day VWAPs" shares one).
    const more = [...ctx.matchAll(/(?:[,;]\s*(?:and\s+|or\s+)?|\s+(?:and|or)\s+)(?:approximately\s+|about\s+|roughly\s+|nearly\s+)?(\d{1,3}(?:\.\d{1,2})?)\s?%\s+(?:to|over|above|relative to|compared to|in excess of|based (?:up)?on)\b/gi)].filter((x) => x.index! >= m[0].length);
    if (more.length && /\b(?:to|over|above|relative to|compared to|in excess of|based (?:up)?on)\b/i.test(ctx.slice(m[0].length, more[0].index))) {
      found.push({ v, score: premiumScore(ctx.slice(0, more[0].index)), i: m.index! });
      more.forEach((x, k) => {
        const w = Number(x[1]);
        const score = premiumScore(ctx.slice(x.index!, more[k + 1]?.index ?? ctx.length));
        // A later figure counts only with a reference that makes it the premium over the last close.
        if (w > 0 && w < 500 && score > 0) found.push({ v: w, score, i: m.index! + x.index! });
      });
      continue;
    }
    found.push({ v, score: premiumScore(ctx), i: m.index! });
  }
  // (Not one the same release also ties to a closing price: score 3 is "unaffected" alone, 0 no reference at all. Zoe's "33%" is both.)
  const kept = found.filter((x) => !(overAverage.has(x.v) && (x.score === 0 || x.score === 3)));
  if (!kept.length) return null;
  kept.sort((a, b) => b.score - a.score || a.i - b.i);
  // Only averages (VWAP, 30-day) were stated: that isn't the premium over the unaffected price.
  return kept[0].score >= 0 ? kept[0].v : null;
}

const SENTENCE_END = /(?<!\b(?:Inc|Corp|Co|Ltd|L\.P|U\.S|No))\.\s+(?=[A-Z])/;
const DOLLARS = String.raw`(?<![A-Z])(?:US\$|\$|USD\s?)\s?(\d{1,4}(?:,\d{3})*(?:\.\d{1,3})?)\s*(trillion|billion|million|bn|mm|mn|B|M)\b`;
const ABOUT = String.raw`(?:(?:approximately|about|roughly|nearly|over)\s+)?`;

/** The words after an amount can name it: "values ADT at approximately $7.6 billion in equity value". */
const LABEL_AFTER = /^\s*(?:(?:in|of)\s+)?(?:(?:total|implied|consolidated|aggregate|approximate)\s+){0,2}(enterprise|equity)\s+value\b/i;

const EV_BESIDE = new RegExp(
  String.raw`${DOLLARS}\s+(?:(?:in|of)\s+)?(?:(?:total|implied|consolidated|aggregate|approximate)\s+){0,2}enterprise\s+value\b|(?<!\b(?:adjusted|lease-adjusted)\s)\benterprise\s+value\s+(?:(?:of|is|at)\s+)?${ABOUT}${DOLLARS}`,
  "i",
);

/**
 * An enterprise value stated beside the amount, in its sentence: the deal's size as a banker quotes it, and usually the
 * release's own headline ("ADT to be Acquired by Thrive Holdings in $15.3 Billion Transaction": "approximately $7.6 billion
 * in equity value and $15.3 billion in enterprise value"). Only when it's the larger: with a cash-rich target the headline
 * stays what the buyer pays. Not the size of what the deal creates ("… $5 billion, creating a company with an enterprise
 * value of $20 billion"), nor the whole company's beside a stake ("values the minority stake being acquired at $7.2 billion,
 * and values the total company at … an enterprise value of $16.8 billion": Emerson / AspenTech). A bullet is a sentence, and
 * "$586¹ million" (a footnote on a slide: NTELOS) is no "$5861 million".
 */
function enterpriseValueBeside(t: string, from: number, usd: number): number | null {
  const sentence = t.slice(from, from + 400).split(SENTENCE_END)[0].split(/[•·●]/)[0];
  const m = EV_BESIDE.exec(sentence);
  if (!m || /\b(?:creat(?:e|es|ing)|form(?:s|ing)\s+(?:a|an|the)|combined|resulting|pro forma|stake|minority|remaining|total company)\b/i.test(sentence.slice(0, m.index + m[0].length))) return null;
  const figure = m[1] ?? m[3];
  if (/^\d{4,}$/.test(figure)) return null;
  const ev = Math.round(num(figure) * unitMult(m[2] ?? m[4]));
  return ev > usd && ev <= MAX_DEAL_VALUE ? ev : null;
}

/** A headline that's a ceiling: "will acquire Nordeus for up to $378 million", "a transaction valued up to $1.1 billion". */
const CEILING = new RegExp(String.raw`\b(?:acquir\w*|acquisition of|purchase of)\b[^.;]{0,220}?\bfor\s+up\s+to\s+${ABOUT}(?:(?:€|£|EUR\s?|GBP\s?|CHF\s?|C\$|CA\$|A\$|AU\$)\s?[\d.,]+\s*(?:million|billion)?\s*\(\s*(?:or\s+)?${ABOUT})?${DOLLARS}|\bvalued\s+up\s+to\s+${ABOUT}${DOLLARS}`, "i");
/** What's paid at once under a ceiling: "$225 million in cash upfront". Not a financing's ("$115 million in upfront proceeds"). */
const UPFRONT = new RegExp(
  String.raw`${DOLLARS}\s+(?:\d\s+)?(?:USD\s+)?(?:(?:in|of)\s+)?(?:(?:cash|stock|equity|consideration)\s+)?(?:(?:(?:is\s+|are\s+|will\s+be\s+)?(?:payable|paid|due|issued)(?:\s+in\s+cash)?|to\s+be\s+(?:paid|issued))\s+)?(?:upfront|up-front|(?:at|upon)\s+(?:the\s+)?clos(?:e|ing))\b(?!\s+(?:financing|funding|proceeds|investment))|\b(?:upfront|up-front)\s+(?:(?:cash\s+)?(?:payment|consideration|purchase\s+price|price|amount)\s+)?of\s+(?:up\s+to\s+)?${ABOUT}${DOLLARS}`,
  "gi",
);
/** (Not "$25 million of net cash at closing": what the target will hold, not what's paid for it.) */
const UPFRONT_DEAL = new RegExp(String.raw`${DOLLARS}\s+(?:(?:in|of)\s+)?(?:cash\s+)?(?:up-?front|as\s+initial\s+consideration|in\s+initial\s+consideration)\b(?!\s+(?:financing|funding|proceeds|investment|fee|license))|\b(?:initial\s+)?(?:up-?front|initial)\s+(?:cash\s+)?(?:payment|consideration|purchase\s+price)(?:\s+at\s+closing)?\s+of\s+${ABOUT}${DOLLARS}|\binitial\s+up-?front\s+${DOLLARS}\s+cash\s+payment\b|\bcash\s+payment\s+at\s+closing\s+of\s+${DOLLARS}|\ba\s+${DOLLARS}\s+initial\s+payment\b`, "gi");
/** The other leg, in dollars of shares: "an upfront payment of $2.5 million in cash and $7.4 million in shares of Agenus common stock" (PhosImmune), "$52.0 million in cash and $34.0 million in equity" (Pernix / Cypress). One leg is no deal's value. */
const OTHER_LEG_IN_SHARES = /^\s*(?:in\s+cash\s*)?,?\s*(?:and|plus)\s+(?:up\s+to\s+)?(?:approximately\s+)?\$\s?\d[\d.,]*\s*(?:million|billion)\s+(?:in|of)\s+(?:[\w-]+\s+){0,3}(?:shares|stock|equity)\b/i;
function upfrontAmount(t: string): number {
  for (const m of t.matchAll(UPFRONT)) {
    if (OTHER_LEG_IN_SHARES.test(t.slice(m.index! + m[0].length, m.index! + m[0].length + 90))) return 0;
    if (!/\bnet\s+cash\b/i.test(t.slice(Math.max(0, m.index! - 60), m.index!))) return Math.round(num(m[1] ?? m[3]) * unitMult(m[2] ?? m[4]));
  }
  return 0;
}
const amountOf = (m: RegExpExecArray | null) => (m ? Math.round(num(m[1] ?? m[3]) * unitMult(m[2] ?? m[4])) : 0);

const CONTRACT_THEN_VALUE =
  /\b(?:(?:sub)?contracts?|awards?|orders?|backlog|extensions?|renewals?)(?:\s+(?:extension|renewal|award|win|modification))?\s*,?\s*(?:(?:that|which|is|was|are|were|has|have|currently|now)\s+)*(?:(?:with|having|for|of|at)\s+)?(?:(?:an?|the)\s+)?(?:(?:total|aggregate|combined|estimated|potential|approximate|initial|maximum|ceiling|lifetime|annual|notional|fair|contract)\s+){0,3}$/i;
const CONTRACT_EARLIER =
  /\b(?:(?:sub)?contracts?(?!\s+(?:manufactur|research|development|logistics|drilling|sales|services?|packag|electronics|compression|pharma|labor|staffing|mining|operator))|(?<=\b(?:an|the)\s)award(?![- ]winning)|(?<!\bin\s)orders?|extensions?|renewals?)\b/i;
const DEAL_WORD = /\b(?:acqui\w*|merge\w*|transactions?|deal|buy\w*|bought|sale|sell\w*|purchase(?!\s+orders?\b)|takeover|combination|tender offer|(?:share|stock)holders?)\b/i;

/**
 * A customer contract valued in the amount's sentence, not the deal: "a contract extension valued at more than $45 million
 * from a longstanding customer" (IEC's results, in the release announcing its sale), "an executed contract and awarded
 * order value of approximately $416 million" (STI Norland), "the largest order in MTS history …, valued at over $70
 * million", "operations contract (total contract value of $4.6 billion)", and an employee's "award of … restricted shares …
 * not to exceed a total value of $3.8 million" (Meta / Crestmark). Only a plain "valued at" or "value of", with the
 * contract right before it or earlier in the sentence and no word of a deal there: "the contract manufacturing business …
 * in an all-cash transaction valued at $8.0 million" (Sparton) and "under the terms of the merger agreement" are deals.
 */
function valuesAContract(t: string, index: number, lead: string): boolean {
  if (/\bstream(?:ing)?\s+(?:interest|agreement)\b/i.test(t.slice(index, index + 220))) return true;
  if (!/^(?:valued at|value of|(?:total|aggregate)\s+value)$/.test(lead)) return false;
  const sentence = t.slice(Math.max(0, index - 240), index).split(/(?<!\b(?:Inc|Corp|Co|Ltd|L\.P|U\.S|No))\.\s+(?=[A-Z])|[;•·●○■▪◾]\s/).pop() ?? "";
  return CONTRACT_THEN_VALUE.test(sentence) || (CONTRACT_EARLIER.test(sentence) && !DEAL_WORD.test(sentence));
}

function statedAsEnterprise(t: string, figure: string, unit: string): boolean {
  const amount = String.raw`(?<![A-Z])(?:US\$|\$|USD\s?)\s?${figure.replace(/[.,]/g, "\\$&")}\s*${unit}\b`;
  return new RegExp(String.raw`(?<!\b(?:adjusted|lease-adjusted)\s)\benterprise\s+value\s+(?:(?:of|is|at)\s+)?${ABOUT}${amount}|${amount}\s+(?:(?:in|of)\s+)?(?:(?:total|implied|consolidated|aggregate|approximate)\s+){0,2}enterprise\s+value\b`, "i").test(t.slice(0, 2500));
}

function statedAsEquity(t: string, figure: string, unit: string): boolean {
  const amount = String.raw`(?<![A-Z])(?:US\$|\$|USD\s?)\s?${figure.replace(/[.,]/g, "\\$&")}\s*${unit}\b`;
  return new RegExp(String.raw`(?<!\ball[- ])\bequity\s+value\s+(?:(?:of|is|at)\s+)?${ABOUT}${amount}|${amount}\s+(?:(?:in|of)\s+)?(?:(?:total|implied|aggregate|approximate)\s+){0,2}equity\s+value\b`, "i").test(t.slice(0, 2500));
}

export function extractValue(raw: string, opts: { agreement?: boolean } = {}): { usd: number; kind: ParsedPress["valueKind"] } | null {
  const priceForRe = opts.agreement ? PRICE_FOR_AGREEMENT : PRICE_FOR;
  // "for a total equity value of approximately 4.1 billion USD" (Angelini / Catalyst).
  const t = raw.replace(/(?<![\d.,$])(\d{1,4}(?:\.\d{1,3})?)\s+(billion|million)\s+USD\b/g, "USD $1 $2").replace(/(\$\s?\d[\d,.]*)\s+\d\s+(billion|million)\b/g, "$1 $2");
  // Once a ceiling has been skipped, the amounts after it explain it (the earn-out, the warrants, the financing).
  let ceiling = 0;
  const re =
    // ("an all-cash transaction that valued the company at $2.8 billion, including the assumption of debt": H&F / At Home.)
    /((?:enterprise|equity|transaction|deal|aggregate|total|purchase|implied)(?:\s+(?:equity|enterprise|transaction|deal|purchase|merger|cash))?\s+(?:value|price|consideration)|acquisition\s+(?:price|consideration)(?=\s+(?:of|is|was|will\s+be)\b)|(?:aggregate\s+|total\s+)?(?:upfront|up-front)\s+(?:consideration|purchase\s+price)(?=\s+of\b)|enterprise\s+valuation|total\s+equity\s+valuation|\bEV\s+of|valued at|(?:that|which)\s+valued\s+the\s+company\s+at|priced at|valuing\b[\w\s,]{0,40}?\bat|value of|values? (?:[\w\s']|\.(?=\w)){0,40}? at)[^$.;•]{0,70}?(?:(?:US|U\.S\.|C|CAD|A)?\$|\bUSD\s?)\s?(\d{1,4}(?:,\d{3})*(?:\.\d{1,3})?)\s*(trillion|billion|million|bn|mm|mn|B|M)\b/gi;
  // A price stated "acquire … for $X in cash": a smaller labelled amount further on is part of it or about something else
  // ("Of the total consideration, $35 million will be used to pay costs …": Acorda / Civitas). A larger one may be the total.
  const statedHit = [...t.matchAll(priceForRe)].find((p) => /^\s*in\s+cash\b/i.test(t.slice(p.index! + p[0].length, p.index! + p[0].length + 12)));
  const statedAt = statedHit ? statedHit.index! : Infinity;
  const statedUsd = statedHit ? Math.round(statedHit[1] ? num(statedHit[1]) * unitMult(statedHit[2]) : num(statedHit[3])) : 0;
  for (const m of t.matchAll(re)) {
    const lead = m[1].toLowerCase();
    // What tax benefits or synergies are worth, not the price: "tax benefits with an estimated present value of approximately $550
    // million" (SNL), "the net present value of the potential synergies will be approximately $2.5 billion" (Level 3), "PV-10
    // (present value discounted at 10%) … of $1.92 billion" (Matador). "Valued at a net present value (NPV) of approximately
    // $805 million" (Polaris) is a price, and its lead is "valued at".
    if (/\bpresent\s+$/i.test(t.slice(Math.max(0, m.index! - 10), m.index!))) continue;
    // What's left once one is taken off: "the present value of expected tax benefits, the net transaction value is approximately
    // $395 million" (Koch Filter), "which at a net present value of approximately $40 million reduces the effective purchase price" (Mortara).
    if (/\b(?:net|effective)\s+$/i.test(t.slice(Math.max(0, m.index! - 12), m.index!)) && /\btax\b/i.test(t.slice(Math.max(0, m.index! - 160), m.index!))) continue;
    // An adjustment's size: "after $4 million in purchase price deductions" (Sebree).
    if (/^purchase\s+price\s+(?:adjustments?|deductions?|reductions?|increases?|holdbacks?)\b(?!\s*\))/i.test(t.slice(m.index!, m.index! + 40))) continue;
    // A firm's range: "companies with enterprise values of $100 million to $750 million" (Charlesbank).
    if (/^enterprise\s+values\b/i.test(m[0])) continue;
    if (/per share/i.test(t.slice(m.index!, m.index! + m[0].length + 12))) continue;
    // Skip non-USD currencies (C$, A$, NT$, HK$, S$ …) — we only report USD. "NT$6.8 billion (approximately US$223 million)".
    if (/(?:^|[\s(])(?:C|CA|CAD|A|AU|AUD|NT|HK|NZ|S|SG|R|MX|Mex)\$/.test(m[0])) continue;
    // ("… to the travel industry and Optal, …, for a total consideration of approximately $1.7 billion": WEX; "the market-leading
    // … company, for total consideration of $22 million": AdXpose.)
    // A stake bought earlier, in the background: "acquiring 36% of … on February 20, 2020, for total consideration of $163 million" (PENN / Barstool).
    if (new RegExp(`\\bacquir(?:ing|ed)\\s+\\d{1,2}(?:\\.\\d+)?%\\s+of\\b[^.;]{0,80}\\b(?:on|in)\\s+(?:(?:${MONTHS})\\s+(?:\\d{1,2},\\s+)?)?(?:19|20)\\d{2}\\b[^.;]{0,40}$`, "i").test(t.slice(Math.max(0, m.index! - 200), m.index!))) continue;
    // A combined company's assets, however long the sentence: "The combined internally managed company, …, is expected to own and manage over 1,350 properties and have an aggregate real estate asset value of approximately $9.6 billion" (GNL / RTL).
    if (/\bcombined\b[^.;]{0,200}$/i.test(t.slice(Math.max(0, m.index! - 200), m.index!)) && /\breal estate\b|\basset value\b/i.test(t.slice(Math.max(0, m.index! - 40), m.index! + m[0].length))) continue;
    // A cash total is the price only when no shares stand beside it (Noble / Diamond's "$600 million total cash paid"; a stock leg elsewhere in the sentence),
    // and said of the deal ("total cash consideration will amount to $3.3 billion": WNS). "for total cash consideration of" is any purchase the text mentions:
    // ONEOK's earlier stake in EnLink ($3.3B; the deal is $4.3B in stock), MacDermid's carve-out from OM Group ($365M).
    // (What the target's holders receive is the price, though: "SJCB's shareholders will receive aggregate cash consideration of $9.5 million".)
    const toHolders = /\b(?:share|stock|unit)?holders\s+(?:will|would|shall)\s+receive\s+(?:an?\s+|the\s+)?$/i.test(t.slice(Math.max(0, m.index! - 80), m.index!));
    // (Then only a stock leg in the same sentence counts, not the next sentence's "each outstanding share of SJCB common stock will be converted …".)
    const stockNear = toHolders
      ? /^[^.]{0,120}\b(?:and|plus)\b[^.]{0,80}\b(?:shares|stock|units)\b/i.test(t.slice(m.index! + m[0].length, m.index! + m[0].length + 220))
      : /\b(?:shares|stock|units|equity)\b/i.test(t.slice(Math.max(0, m.index! - 200), m.index! + m[0].length + 120));
    if (/^(?:aggregate|total)\s+cash\s+consideration$/.test(lead) && (stockNear || (/^\s*of\b/i.test(m[0].slice(m[1].length)) && !toHolders) || /\bfrom\s*$/i.test(m[0].slice(0, m[0].indexOf("$"))))) continue;
    // A share of the price: "Of that purchase price, $470 million will be distributed to Green Dot shareholders, while $155
    // million will be invested into the bank" (Smith Ventures paid $690 million for Green Dot's fintech business).
    // (At a sentence's start, or a named part of it: "The cash portion of the purchase price was reduced from $850 million".)
    if (/(?:^|[.;:]\s+|\b(?:portion|part|balance|remainder)\s+)of\s+(?:that|the|this|such)\s+$/i.test(t.slice(Math.max(0, m.index! - 24), m.index!))) continue;
    // "an increase in the aggregate merger consideration to stockholders of approximately $10 million" is how much was added (Physicians Formula, $74.9M).
    if (/\b(?:increase|decrease|reduction)\s+(?:in|of)\s+(?:the\s+)?$/i.test(t.slice(Math.max(0, m.index! - 24), m.index!))) continue;
    // "Acquisition price of approximately $490 million" in the highlights, then "a cash and stock transaction valued (including outstanding AV Homes debt) at approximately $963 million" (Taylor Morrison).
    if (/^acquisition\s/.test(lead) && /\btransaction\s+valued\b[^.;$]{0,70}\bat\s+(?:approximately\s+|about\s+)?\$/i.test(t.slice(m.index! + m[0].length, m.index! + m[0].length + 1500))) continue;
    const ownContext = valueContext(t, m.index!, m[0].length);
    const selfNamed = /\b(?:transaction|deal|acquisition|merger)\s+(?:is\s+|was\s+|will\s+be\s+)?valued\s+at\b/i.test(t.slice(Math.max(0, m.index! - 30), m.index! + m[0].length));
    if (isNotDealValue(selfNamed ? ownContext.split(/,\s+(?=in\s+an?\b)/).pop()!.replace(/\b(?:market\S*|industry|opportunit\w*)/gi, "") : /\b(?:total|aggregate)\s+(?:up-?front\s+)?consideration$/.test(lead) ? ownContext.replace(/\b(?:market\S*|industry|opportunit\w*)/gi, "") : ownContext)) continue;
    if (!/transaction|deal|enterprise|equity/.test(lead) && /\bshares\b[^.]{0,60}\bwith\s+(?:an?\s+)?(?:aggregate\s+|total\s+)?$/i.test(t.slice(Math.max(0, m.index! - 90), m.index!))) continue;
    if (valuesAContract(t, m.index!, lead)) continue;
    // A tax benefit or a carrying value, not the price: "for $447 million in cash, including the present value of
    // approximately $40 million in expected tax benefits" (Graco / Valco Melton), "purchase price, net of expected tax
    // benefits of ~$300 million" (Lowe's / FBM), "The purchase price includes approximately $107 million of tax benefits"
    // (TransDigm / PneuDraulics), "carrying value of $250 million" (Altria's JUUL stake beside NJOY).
    // (Not "valued at a net present value (NPV) of approximately $805 million" (Polaris / Boat Holdings), nor "an enterprise
    // value, net of tax assets, of approximately $815 million" (Jacobs / KeyW).)
    const span = t.slice(Math.max(0, m.index! - 12), m.index! + m[0].length);
    if ((!/\bvalued\s+at\b/i.test(m[0]) && /\b(?:present|carrying|book|fair|principal)\s+value\b/i.test(span)) || /\btax\s+(?:benefits?|attributes?|assets?|savings?|shields?|deductions?)\s+(?:of|with|having|worth|valued|is|are)\b/i.test(span) || /^\s*(?:of|in)\s+(?:[\w-]+\s+){0,3}tax\s+(?:benefits?|attributes?|assets?|savings?|shields?|deductions?)\b/i.test(t.slice(m.index! + m[0].length, m.index! + m[0].length + 60))) continue;
    // An adjustment to the price, not the price: "The total transaction consideration is also subject to a downward
    // adjustment of a maximum $110 million" (Amazon / Globalstar). Only the amount the adjustment is of: "the purchase
    // price, subject to customary adjustments, of $2.4 billion" is the price.
    const dollar = m[0].indexOf("$");
    // Another clause's amount: "with the balance valued at market price, and $15.5 million in … notes" (VaultLogix).
    if (dollar > 0 && /^(?:valued at|value of)$/.test(lead) && /,\s*(?:and|plus|as well as)\s/i.test(m[0].slice(0, dollar))) continue;
    // Only a price written right there: "priced at LIBOR + 525bps …, as well as a five-year $50 million revolving line of credit" (GTT).
    if (lead === "priced at" && !/^priced at\s+(?:(?:approximately|about|roughly|nearly)\s+)?(?:US|U\.S\.)?$/i.test(m[0].slice(0, dollar))) continue;
    // A first instalment: "The purchase price will be paid in three tranches with $80.0 million paid at closing" (Virtusa / eTouch).
    if (dollar > 0 && /\b(?:tranches|instal?lments?)\b/i.test(m[0].slice(0, dollar))) continue;
    // A cap on one leg: "cash elections capped at a cap equal to 50% of the total transaction consideration, or approximately
    // $19.2 million" (Harte Hanks).
    if (/(?<!\bmarket\s)\bcap(?:ped)?\s+(?:equal\s+to|at|of)\b[^.;]*$/i.test(t.slice(Math.max(0, m.index! - 80), m.index!))) continue;
    if (dollar > 0 && /\b(?:adjustment|reduction|decrease|holdback|escrow)s?\s+(?:of\s+)?(?:up\s+to\s+|a\s+maximum\s+(?:of\s+)?|approximately\s+)?(?:US|U\.S\.)?$/i.test(m[0].slice(0, dollar))) continue;
    // A ceiling, not the price: "valued at up to $1.3 billion", which the release goes on to explain "includes up to $150
    // million in earnout" in another sentence (IonQ / Elisity).
    // (Also in another currency first: "includes up to €10 million (approximately $11.6 million …) payable over 3 years" (GroGlass).)
    if (dollar > 0 && !/\b(?:upfront|up-front)\b/i.test(lead) && /\bup\s+to\s+(?:approximately\s+|about\s+)?(?:(?:€|£|EUR\s?|GBP\s?|CHF\s?|C\$|CA\$|A\$|AU\$)\s?[\d.,]+\s*(?:million|billion)?\s*\(\s*(?:or\s+)?(?:approximately\s+|about\s+)?)?(?:US|U\.S\.)?$/i.test(m[0].slice(0, dollar))) {
      ceiling = Math.max(ceiling, num(m[2]) * unitMult(m[3]));
      continue;
    }
    // "$200 million of run-rate cost synergies" is not a price.
    // Nor a later instalment: "Thermo Fisher has agreed to pay $125 million in January 2027".
    const after = t.slice(m.index! + m[0].length, m.index! + m[0].length + 60);
    if (/^\s*(?:of|in)?\s*(?:(?:annual|annualized|run-rate|cost|revenue|pre-tax|net)\s+)*synerg/i.test(after)) continue;
    // Nor a range, an estimate: "The implied aggregate value is estimated to be $825mm - $1.1bn" (Green Dot).
    if (/^\s*[-–—]\s*(?:US)?\$\s?\d/.test(after)) continue;
    if (/^\s*in\s+(?:January|February|March|April|May|June|July|August|September|October|November|December)\s+\d{4}/.test(after)) continue;
    // Nor a year's activity: "valued at $212 billion in the year ended March 31, 2020" (a firm's track record).
    if (/^\s*(?:in|during|for|over) the (?:fiscal |twelve months |calendar )?(?:year|twelve months) ended/i.test(after)) continue;
    // Nor costs or "value creation": "$2.8 billion in value creation …, net of ~$400 million in expected one-time
    // transaction and integration costs" (Aon / NFP).
    if (/^\s*(?:in|of)\s+(?:(?:expected|estimated|one-time|total)\s+)*(?:value creation|transaction|integration|restructuring|financing)\b/i.test(after)) continue;
    // The size of what the deal creates, not its price: "creating a premier … business, with an initial enterprise
    // value over $35 billion" (EQT / Equitrans), "the resulting company will have …".
    // Same sentence only: "… acquire Webster for $12.3 billion" after a sentence about creating a bank still counts.
    const sentenceBefore = t.slice(Math.max(0, m.index! - 160), m.index!).split(/(?<![A-Z])\.\s|;\s|•\s|\s[•+■]\s/).pop() ?? "";
    // ("Following the merger, CMFT will be one of the largest credit-focused REITs with approximately $6.1 billion in enterprise value".)
    // (A power plant's "combined cycle" isn't: Vistra / Cogentrix.)
    if (/\b(?:creat(?:e|es|ing)|form(?:s|ing)\s+(?:a|an|the)|combined(?!\s+cycle\b)|resulting(?!\s+in\b)|following\s+the\s+(?:merger|transaction|combination|closing|acquisition))\b/i.test(sentenceBefore)) continue;
    // Nor the most the sellers could get: "Selling stockholders may earn additional consideration of up to $97.5 million
    // …, bringing total potential transaction value to approximately $455 million" (Cardinal / Hughes Brothers, bought
    // "for $357.5 million"). A total that includes an earn-out or other contingent payment is not the price agreed.
    // (Nor a collar's bounds: "the maximum value of the IBG common stock at closing would be approximately $11 million and
    // the minimum value … approximately $9 million".)
    if (/\b(?:potential|maximum|minimum)\s+(?:(?:total|aggregate)\s+)?$/i.test(sentenceBefore)) continue;
    if (/\b(?:tax\s+(?:benefits?|assets?|attributes?|shields?|savings)|NOLs?|net operating loss(?:es)?)\b[^.;]{0,120}$/i.test(sentenceBefore)) continue;
    // "$122 Million (including contingent consideration)", "valued at up to $14.5 million, including earnouts", "The
    // transaction, including the $75 million in contingent consideration, is valued at $216 million" (SteadyMed). Not
    // "$20 million in upfront cash plus … potential contingent payments of up to $14 million" (Sientra / Miramar).
    const CONTINGENT_PART = String.raw`(?:earn-?outs?|contingent|milestones?|CVRs?|additional consideration)`;
    const afterAmount = t.slice(m.index! + m[0].length, m.index! + m[0].length + 120).split(/(?<!\b(?:Inc|Corp|Co|Ltd|L\.P|U\.S|No))\.\s+(?=[A-Z])|;/)[0];
    if (new RegExp(String.raw`^[^.;]{0,40}?\b(?:including|includes|inclusive of|which include[sd]?)\b(?:(?!\bexclud)[^.;]){0,60}?\b${CONTINGENT_PART}`, "i").test(afterAmount)) {
      // The part it names in dollars comes off: "valued at $4.9 billion, inclusive of a contingent payment of up to $400 million" (ZT Systems).
      const part = amountOf(new RegExp(DOLLARS, "i").exec(afterAmount));
      const total = num(m[2]) * unitMult(m[3]);
      if (part && part * 2 <= total) return { usd: Math.round(total - part), kind: lead.includes("enterprise") ? "enterprise" : "transaction" };
      continue;
    }
    const leadIn = t.slice(Math.max(0, m.index! - 300), m.index!).split(/(?<!\b(?:Inc|Corp|Co|Ltd|L\.P|U\.S|No))\.\s+(?=[A-Z])|[•·;]\s/).pop() ?? "";
    if (new RegExp(String.raw`\b(?:including|inclusive of)\b(?:(?!\bexclud)[^.;]){0,80}?\b${CONTINGENT_PART}\b[^.;]{0,60}$|\b${CONTINGENT_PART}\b[^.;]{0,200}\bbringing\b[^.;]{0,80}$`, "i").test(leadIn)) continue;
    // A ceiling written on the per-share right, not the amount: "the potential per-share price (up to $20.00) represents
    // approximately $2.1 billion" (Avadel), "up to $4.00 per share in CVRs, for a total deal value of about $3.5 billion" (Chinook).
    if (/\bup\s+to\b(?:[^.;]|\.(?=\d)){0,120}\b(?:per[- ]share|CVRs?|contingent)\b|\b(?:per[- ]share|CVRs?|contingent)\b(?:[^.;]|\.(?=\d)){0,120}\bup\s+to\b|\bpotential\s+per[- ]share\b/i.test(leadIn)) {
      ceiling = num(m[2]) * unitMult(m[3]);
      continue;
    }
    // The amount can come first: "Transaction at $13 Billion Equity Value and $25 Billion Consolidated Enterprise Value"
    // (Endeavor) paired "Equity Value" with the $25 billion after it.
    const amountFirst = /\b(?:value|consideration|purchase\s+price)$/.test(lead)
      ? /(?<![A-Z]{1,3})(?:US\$|\$|USD\s?)\s?(\d{1,4}(?:,\d{3})*(?:\.\d{1,3})?)\s*(trillion|billion|million|bn|mm|mn|B|M)\s+(?:in\s+)?(?:(?:consolidated|implied|total|aggregate|approximate)\s+){0,2}$/i.exec(t.slice(Math.max(0, m.index! - 40), m.index!))
      : null;
    if (amountFirst && /\bup\s+to\s+(?:an?\s+)?$/i.test(t.slice(Math.max(0, m.index! - 40 - 12), m.index! - amountFirst[0].length))) {
      ceiling = num(amountFirst[1]) * unitMult(amountFirst[2]);
      continue;
    }
    const usd = Math.round(amountFirst ? num(amountFirst[1]) * unitMult(amountFirst[2]) : num(m[2]) * unitMult(m[3])); // whole dollars: 1.035 × 1e9 is 1034999999.9999999
    if (usd < 1e6 || usd > MAX_DEAL_VALUE) continue;
    // One leg: "upfront consideration of $18 million in cash and $9 million in AIRJ common stock" (BitSink) is both. With a share
    // count instead no total is stated, and the amounts after it explain it (the shares' value, the acquired cash), as after a ceiling.
    if (!amountFirst) {
      const tail = t.slice(m.index! + m[0].length, m.index! + m[0].length + 140);
      const legs = OTHER_LEG.exec(tail);
      if (legs) {
        const total = Math.round(usd + num(legs[1] ?? legs[3]) * unitMult(legs[2] ?? legs[4]));
        if (total <= MAX_DEAL_VALUE) return { usd: total, kind: "transaction" };
      }
      if (SHARE_LEG.test(tail)) {
        // ("$560 million in cash and 14 million shares of Magnite stock, for a total of $1.17 billion": SpotX.)
        const whole = /^[^.;]{0,140}?\bfor\s+a\s+total\s+(?:value\s+)?of\s+(?:approximately\s+)?\$\s?(\d[\d,.]*)\s*(billion|million)\b/i.exec(tail);
        if (whole) return { usd: Math.round(num(whole[1]) * unitMult(whole[2])), kind: "transaction" };
        break;
      }
    }
    if (m.index! > statedAt && usd < statedUsd && !lead.includes("enterprise")) continue;
    // What a stake's price implies for the whole company isn't the price: "the remaining equity stake for approximately
    // $400 million, reflecting an implied enterprise valuation of approximately $800 million" (CBRE / Industrious).
    if ((lead === "enterprise valuation" || lead === "ev of") && /\b(?:stake|minority|remaining|expected\s+to\s+have|would\s+have)\b/i.test(sentenceBefore)) continue;
    // The words up to the amount, not just the lead: "values EA at an enterprise value of approximately $55 billion".
    const named = amountFirst ? lead : (dollar > 0 ? m[0].slice(0, dollar) : m[0]).toLowerCase();
    // (A later amount named as the deal's whole value counts: "CVRs valued at up to $1 billion … a total equity value of
    // $4.8 billion", Bristol Myers / Mirati. Unless it is the ceiling again: Poseida's "up to $1.5 billion" is "a total equity
    // value of approximately $1.5 billion" with its CVR, and Roche's own release says "$1.0 billion at closing".)
    if (ceiling && usd === Math.round(ceiling)) continue;
    if (ceiling && !/\b(?:upfront|up-front|(?:at|upon)\s+(?:the\s+)?closing|base purchase price|(?:enterprise|equity) value)\b/i.test(t.slice(Math.max(0, m.index! - 5), m.index!) + named + after)) continue;
    const label = amountFirst ? undefined : LABEL_AFTER.exec(after)?.[1].toLowerCase();
    // "an all-equity transaction valued at approximately $4.1 billion, including Sitio's net debt of approximately $1.1 billion" says how it's paid, not an equity value, and a stated total that includes the debt is an enterprise value.
    const allEquity = /\ball[- ]$/i.test(t.slice(Math.max(0, m.index! - 4), m.index!));
    const withDebt = /^[^.;]{0,20}?\b(?:including|inclusive of)\b(?:(?!\bpreferred\b)[^.;]){0,50}?\b(?:net debt|debt|net leverage)\b/i.test(after);
    const kind = label ? (label as "enterprise" | "equity") : named.includes("enterprise value") || lead.includes("enterprise") || lead === "ev of" || withDebt ? "enterprise" : named.includes("equity value") || (lead.includes("equity") && !allEquity) ? "equity" : "transaction";
    const ev = kind === "enterprise" ? null : enterpriseValueBeside(t, m.index! + Math.max(0, dollar), usd);
    if (ev) return { usd: ev, kind: "enterprise" };
    // A headline's "Transaction Valued at $167 Million" that the text gives as that same enterprise value (IEC, Kellanova).
    if (kind === "transaction" && !amountFirst && statedAsEnterprise(t, m[2], m[3])) return { usd, kind: "enterprise" };
    // The same amount labelled further on: "a total consideration of approximately $4.1 billion" in a bullet, "a total equity value of approximately $4.1 billion" in the text (Angelini / Catalyst).
    if (kind === "transaction" && !amountFirst && !withDebt && statedAsEquity(t, m[2], m[3])) return { usd, kind: "equity" };
    return { usd, kind };
  }
  // A value written in full dollars: "an all-cash transaction valued at approximately $586,000,000" (ProSight).
  for (const m of t.matchAll(/\b((?:enterprise|equity|transaction|deal)\s+value\s+of|(?:transaction|deal|merger|acquisition)\s+(?:is\s+)?valued\s+at)\s+(?:approximately\s+|about\s+)?(?:US)?\$\s?(\d{1,3}(?:,\d{3}){2,3})(?![\d.,]*\d)(?!\s*(?:thousand|million|billion))/gi)) {
    if (isNotDealValue(valueContext(t, m.index!, m[0].length)) || valuesAContract(t, m.index!, m[1].toLowerCase())) continue;
    const sb = t.slice(Math.max(0, m.index! - 160), m.index!).split(/(?<![A-Z])\.\s|;\s|•\s|\s[•+■]\s/).pop() ?? "";
    if (/\b(?:creat(?:e|es|ing)|form(?:s|ing)\s+(?:a|an|the)|combined|resulting|following\s+the\s+(?:merger|transaction|combination|closing|acquisition)|potential|maximum|minimum)\b/i.test(sb)) continue;
    const usd = num(m[2]);
    if (usd < 1e6 || usd > MAX_DEAL_VALUE) continue;
    const l = m[1].toLowerCase();
    return { usd, kind: l.includes("enterprise") ? "enterprise" : l.includes("equity") ? "equity" : "transaction" };
  }
  // "The total consideration for the transaction, including the assumption and/or repayment of CoreSite's existing debt at closing, is approximately $10.1 billion."
  for (const m of t.matchAll(/\b(?:(?:total|aggregate)\s+(?:transaction\s+|merger\s+)?consideration(?:\s+for\s+the\s+(?:transaction|merger|acquisition))?|total\s+(?:transaction\s+)?value\s+for\s+the\s+(?:transaction|merger|acquisition)|the\s+consideration\s+(?:payable\s+for|to)\s+[A-Z][\w&.'’-]*)\b((?:(?!\$)[^.;]){0,120}?)\b(?:is|was|will be)\s+(?:approximately\s+|about\s+)?\$\s?(\d{1,4}(?:\.\d{1,3})?)\s*(billion|million)\b/gi)) {
    // Not a ceiling: "maximum aggregate consideration of $75 million", with an initial $20.4 million (PPHC / TAP).
    if (/\b(?:maximum|potential)\s+$/i.test(t.slice(Math.max(0, m.index! - 12), m.index!))) continue;
    return { usd: Math.round(num(m[2]) * unitMult(m[3])), kind: /\b(?:debt|net debt)\b/i.test(m[1]) ? "enterprise" : "transaction" };
  }
  // Private-company deals usually just say "acquired Widget Co. … for $185 million" (or "for USD 6.2 billion").
  for (const m of t.matchAll(priceForRe)) {
    const end = m.index! + m[0].length;
    // Someone else's purchase: "spectrum in Chicago, which Leap purchased for $204 million" (AT&T / Leap), "Store Capital, who will purchase ASTI's real estate for $5 million" (Synalloy).
    if (/^purchas/i.test(m[0]) && /\b(?:which\s+[\w&.'’-]+(?:\s+[\w&.'’-]+)?|who(?:\s+will|\s+would)?)\s+$/i.test(t.slice(Math.max(0, m.index! - 50), m.index!))) continue;
    // Not preferred stock bought from the Treasury beside the merger (C&F / Central Virginia, $3.35 million).
    if (/^purchas/i.test(m[0]) && /\bpreferred\b/i.test(m[0] + t.slice(end, end + 60))) continue;
    // Nor land bought alongside: "purchase from the sellers … certain real property … for $30 million" (Construction Partners / Lone Star).
    if (/^purchas/i.test(m[0]) && /\breal (?:property|estate)\b/i.test(m[0])) continue;
    // A total with its milestones in it; the upfront part is read below: "for $445 million, consisting of $210 million upfront and $235 million in potential sales-based milestone payments" (Mirum / Travere).
    // (An earn-out added after it isn't in the total: "for $163.5 million, consisting of $141.8 million in cash at closing and $21.7 million in notes …, plus a structured earnout": Tutor Perini / Lunda.)
    if (/^\s*,?\s*(?:consisting|comprised|composed)\s+of\b(?:(?!\bplus\b)[^.;]|\.(?=\d)){0,140}?\b(?:milestones?|contingent|earn-?outs?)\b/i.test(t.slice(end, end + 180))) continue;
    // Not the deal: "As part of enabling the acquisition, … a private placement transaction … for approximately $7.5 million"
    // (Selectica / Iasta), "Safehold will acquire iStar's interest in the … funds in cash for $79 million".
    if (/\b(?:private placement|public offering|registered direct|equity financing|credit facility|term loan|notes? offering)\b/i.test(m[0])) continue;
    // (Or a part of the company bought from someone else: "Smith Ventures will acquire Green Dot's non-bank financial technology
    // business assets and operations from CommerceOne for $690 million", while Green Dot itself merges into CommerceOne. Not
    // the company's own sale of what is left of it: "Wyndham Worldwide will acquire La Quinta's hotel franchise and hotel
    // management businesses for $1.95 billion", "Prologis will acquire IPT's wholly owned real estate assets for $3.99 billion".)
    if (/\w['’]s\s+(?:[\w%-]+\s+){0,3}(?:interests?|stake)\b|\w['’]s\s+(?:[\w%-]+\s+){0,6}(?:business(?:es)?|assets|operations|division|unit|segment)\s+(?:and\s+(?:[\w%-]+\s+){0,2})?from\s+[A-Z]/.test(m[0])) continue;
    // The amount's own sentence after it: "… or approximately $158,700,000, subject to customary closing adjustments.
    // Founded in 1969, …" is a price.
    if (isNotDealValue(t.slice(end - 40, end) + t.slice(end, end + 50).split(SENTENCE_END)[0].split(/,\s+(?:expanding|representing|reflecting|which|adding|bringing|with)\b|\s+and\s+(?:has|had|generated|generates)\b/)[0])) continue;
    // One leg: "for $140 million in cash and 256,984 shares of TFIN common stock" (Greenscreens.ai).
    if (SHARE_LEG.test(t.slice(end, end + 100))) continue;
    // The same, further on or in words: "for $78 million in cash and eight million shares of Emulex stock", "for $3 billion
    // in cash, a portion of which will be paid over time, and $300 million of Walmart shares". Blank: the shares' worth is unstated.
    // (Not a stated second leg in dollars right after the cash, which OTHER_LEG adds, nor an earn-out's.)
    const ownSentence = t.slice(end, end + 300).split(SENTENCE_END)[0];
    if (/^\s*in\s+cash\b/i.test(ownSentence) && !OTHER_LEG.test(t.slice(end, end + 140)) && /(?:,|\band\b|\bplus\b)\s+(?:approximately\s+|about\s+)?(?:(?:\d[\d,.]*|one|two|three|four|five|six|seven|eight|nine|ten)(?:\s+million)?\s+(?:[\w-]+\s+){0,3}(?:shares|stock)\b|\$\s?\d[\d.,]*\s*(?:million|billion)\s+(?:worth\s+)?of\s+(?:[\w&.'’-]+\s+){0,4}(?:shares|stock)\b(?!\s+units))/i.test(ownSentence) && !/\b(?:earn-?outs?|contingent|milestones?|potential)\b/i.test(ownSentence)) continue;
    const usd = Math.round(m[1] ? num(m[1]) * unitMult(m[2]) : num(m[3]));
    if (usd < 1e6 || usd > MAX_DEAL_VALUE) continue;
    // Both legs in dollars make the price: "for $250 million in cash and $370 million in Mirum common stock" (Bluejay).
    const legs = OTHER_LEG.exec(t.slice(end, end + 140));
    if (legs) {
      const total = Math.round(usd + num(legs[1] ?? legs[3]) * unitMult(legs[2] ?? legs[4]));
      if (total <= MAX_DEAL_VALUE) return { usd: total, kind: "transaction" };
    }
    // "… for approximately $8 billion in equity value" (Salesforce / Informatica).
    const label = LABEL_AFTER.exec(t.slice(end, end + 60))?.[1].toLowerCase() as "enterprise" | "equity" | undefined;
    const ev = label === "enterprise" ? null : enterpriseValueBeside(t, end, usd);
    return ev ? { usd: ev, kind: "enterprise" } : { usd, kind: label ?? "transaction" };
  }
  // What's paid per share, stated in total: "$40.00 per share in cash, or a total of $3.2 billion" (Chinook), "$7.00 per
  // share at closing, or $0.8 billion" (Regulus). A number of shares a company could have.
  for (const m of t.matchAll(/(?<![A-Z])\$\s?(\d{1,4}(?:\.\d{1,4})?)\s+(?:per|a)\s+(?:[A-Z][\w&.'’-]*\s+){0,3}(?:common\s+|ordinary\s+)?share\b[^.;$]{0,60}?[,-]?\s+or\s+(?:a\s+total(?:\s+cash)?(?:\s+consideration)?\s+of\s+|an\s+aggregate(?:\s+of)?\s+)?(?:approximately\s+|about\s+)?\$\s?(\d{1,4}(?:\.\d{1,3})?)\s*(billion|million)\b/gi)) {
    const usd = Math.round(num(m[2]) * unitMult(m[3]));
    const shares = usd / Number(m[1]);
    // (Not "a cash dividend of $0.30 per common share or $10.7 million": Shutterstock's results.)
    if (/\b(?:dividends?|distributions?|repurchas\w*|buy-?backs?)\b/i.test(t.slice(Math.max(0, m.index! - 120), m.index!))) continue;
    const end = m.index! + m[0].length;
    const tail = t.slice(end, end + 60);
    // "$0.06 per share (CAD), or approximately $1.8 million (CAD)" (Big Lots / Liquidation World).
    if (/^\s*\(?\s*(?:CAD|CDN|AUD|NZD|HKD|SGD|MXN|EUR|GBP|CHF|JPY)\b/.test(tail)) continue;
    if (usd >= 1e6 && shares >= 5e5 && shares <= 15e9) {
      // "or approximately $835 million in aggregate equity value", "or $2.7 billion in total enterprise value".
      const label = LABEL_AFTER.exec(tail)?.[1].toLowerCase() as "enterprise" | "equity" | undefined;
      const ev = label === "enterprise" ? null : enterpriseValueBeside(t, end, usd);
      return ev ? { usd: ev, kind: "enterprise" } : { usd, kind: label ?? "transaction" };
    }
  }
  for (const m of t.matchAll(/(?<![A-Z])\$\s?(\d{1,4}(?:\.\d{1,4})?)\s+per\s+(?:[A-Z][\w&.'’-]*\s+){0,3}share\s+in\s+cash\s*\(\s*an\s+aggregate\s+of\s+(?:approximately\s+)?\$\s?(\d{1,4}(?:\.\d{1,3})?)\s*(billion|million)\s*\)/gi)) {
    const usd = Math.round(num(m[2]) * unitMult(m[3]));
    const shares = usd / Number(m[1]);
    if (usd >= 1e6 && shares >= 5e5 && shares <= 15e9) return { usd, kind: "equity" };
  }
  // Only a real share of the ceiling: "$1 million at closing" under "up to $24.5 million" is some other payment.
  const top = ceiling || amountOf(CEILING.exec(t));
  if (!top) {
    const PAID = /\bwill\s+pay\s+(?:[A-Z][\w&.'’-]*\s+(?:shareholders|stockholders|holders|sellers|owners)\s+)?(?:approximately\s+|about\s+)?\$\s?(\d{1,4}(?:\.\d{1,3})?)\s*(billion|million)\s+(?:in\s+cash(?:\s+and\s+stock)?\s+)?to\s+acquire\b|\bconsideration\s+for\s+the\s+[^.;]{0,40}?\bwill\s+consist\s+of\s+(?:an?\s+)?(?:initial\s+)?cash\s+payment\s+of\s+\$\s?(\d{1,4}(?:\.\d{1,3})?)\s*(billion|million)\b|\bresulting\s+in\s+a\s+total\s+cash\s+payment\s+of\s+(?:approximately\s+)?\$\s?(\d{1,4}(?:\.\d{1,3})?)\s*(billion|million)\s+to\b|\bwill\s+pay\s+[A-Z][\w&.'’-]*\s+(?:shareholders|stockholders|holders|sellers|owners)\s+\$\s?(\d{1,4}(?:\.\d{1,3})?)\s*(billion|million)\b/;
    const paid = PAID.exec(t);
    if (paid) {
      const a = paid[1] ?? paid[3] ?? paid[5] ?? paid[7];
      const u = paid[2] ?? paid[4] ?? paid[6] ?? paid[8];
      const usd = Math.round(num(a) * unitMult(u));
      if (usd >= 1e6 && usd <= MAX_DEAL_VALUE) return { usd, kind: "transaction" };
    }
    // The amount written first or with a verb: "Masimo will pay approximately $1.025 billion, subject to adjustments, for the acquisition",
    // "Under the terms of the merger agreement, the Company paid a total of $532 million", "The cash transaction of $350 million was funded",
    // "The $540 million all-cash transaction has been", "its previously announced $540 million all-cash acquisition of", "in a $45.4 million
    // (€37.5 million) cash transaction", "The approximately $1.0 billion acquisition".
    for (const re of [
      /\bwill\s+pay\s+(?:approximately\s+|about\s+)?\$\s?(\d{1,4}(?:\.\d{1,3})?)\s*(billion|million)\s*,?\s+(?:subject\s+to\s+[^.;]{0,40},\s+)?for\s+the\s+acquisition\b/,
      /\bterms\s+of\s+the\s+(?:merger\s+)?agreement,\s+[^.;]{0,40}?\bpaid\s+a\s+total\s+of\s+(?:approximately\s+)?\$\s?(\d{1,4}(?:\.\d{1,3})?)\s*(billion|million)\b/,
      /\b[Tt]he\s+(?:all[- ])?cash\s+transaction\s+of\s+(?:approximately\s+)?\$\s?(\d{1,4}(?:\.\d{1,3})?)\s*(billion|million)\b/,
      /\b[Tt]he\s+(?:approximately\s+)?\$\s?(\d{1,4}(?:\.\d{1,3})?)\s*(billion|million)\s+purchase\s+price\b/,
      /\bwill\s+pay\s+(?:approximately\s+|about\s+)?\$\s?(\d{1,4}(?:\.\d{1,3})?)\s*(billion|million)\s+in\s+cash\s+at\s+(?:the\s+)?closing\b(?![^.;]{0,80}\b(?:shares|stock)\b)/,
      /\b[Cc]onsideration\s+for\s+the\s+transaction\s+consists\s+of\s+\$\s?(\d{1,4}(?:\.\d{1,3})?)\s*(billion|million)\s+of\s+cash\b/,
      /\bwill\s+provide\s+\$\s?(\d{1,4}(?:\.\d{1,3})?)\s*(billion|million)\s+in\s+total\s+consideration\b/,
      // (Not after a preposition, some other deal: "he held a lead role in the $4 billion acquisition of Gambro", in a release on Melinta's new officer.)
      /(?<!\b(?:in|on|for|with|to|from|including|like|during|after|before|than)\s)\b[Tt]he\s+(?:approximately\s+)?\$\s?(\d{1,4}(?:\.\d{1,3})?)\s*(billion|million)\s+(?:all[- ]cash\s+|all[- ]stock\s+|cash\s+|stock\s+)?(?:transaction|acquisition|merger)\b(?!\s+(?:of|with|by)\s+(?:other|another))/,
      /\bpreviously\s+announced\s+\$\s?(\d{1,4}(?:\.\d{1,3})?)\s*(billion|million)\s+(?:all[- ]cash\s+|all[- ]stock\s+|cash\s+|stock\s+)?(?:transaction|acquisition|merger)\b/,
      /\bin\s+an?\s+\$\s?(\d{1,4}(?:\.\d{1,3})?)\s*(billion|million)\s+(?:\([^)]{0,30}\)\s+)?(?:all[- ])?cash\s+transaction\b/,
    ]) {
      const a = re.exec(t);
      if (!a) continue;
      const usd = Math.round(num(a[1]) * unitMult(a[2]));
      if (usd >= 1e6 && usd <= MAX_DEAL_VALUE) return { usd, kind: "transaction" };
    }
    for (const m of t.matchAll(UPFRONT_DEAL)) {
      const before = t.slice(Math.max(0, m.index! - 260), m.index!).split(/(?<!\b(?:Inc|Corp|Co|Ltd|L\.P|U\.S|No))\.\s+(?=["“A-Z])/).pop() ?? "";
      if (!/\b(?:acquir\w*|purchas\w*|merger|will\s+pay|paid|transaction\s+(?:consists|includes)|(?:shareholders|stockholders|holders|sellers|owners)\b[^.;]{0,40}\breceive|in\s+exchange\s+for)\b/i.test(before + m[0])) continue;
      if (/\b(?:license|licensing|collaboration|royalt\w+\s+interest|option\s+agreement|private\s+placement)\b/i.test(before)) continue;
      if (OTHER_LEG_IN_SHARES.test(t.slice(m.index! + m[0].length, m.index! + m[0].length + 90))) continue;
      // …or further on in its sentence: "GE will be paid a $2.9 billion up-front cash payment, and GE and its shareholders will receive 50.1% of the fully diluted outstanding shares of Wabtec";
      // "for a $1 million upfront payment, 622,756 shares of common stock" (Akers); "$60 million in upfront cash, $30 million in Intrexon common stock" (Trans Ova). An upfront paid in stock is the upfront ("$10 million in shares of Agenus common stock").
      if (/(?:,|\band\b|\bplus\b)[^.;]{0,80}?\b(?:receive|issue|issuance\s+of)\b(?:[^.;]|\.(?=\d)){0,60}?\b(?:shares|common\s+stock)\b|^[^.;]{0,30}?,\s*(?:approximately\s+)?[\d,.]+(?:\s*(?:million|billion))?\s+(?:[\w-]+\s+){0,3}shares\b|,\s*(?:approximately\s+)?\$\s?\d[\d.,]*\s*(?:million|billion)\s+in\s+(?:[\w&-]+\s+){0,3}(?:common\s+stock|shares|equity)\b/i.test(t.slice(m.index! + m[0].length, m.index! + m[0].length + 260).split(/(?<!\b(?:Inc|Corp|Co|Ltd|L\.P|U\.S|No))\.\s+(?=["“A-Z])/)[0])) continue;
      // One leg with a count of shares beside it says no total ("$750 million cash and approximately 0.92 million shares": DustPhotonics).
      if (/^\s*(?:in\s+)?(?:cash\s+)?(?:up-?front\s+)?(?:at\s+closing\s+)?,?\s*(?:and|plus)\s+(?:approximately\s+)?[\d,.]+(?:\s*(?:million|billion))?\s+(?:[\w-]+\s+){0,3}(?:shares|units)\b/i.test(t.slice(m.index! + m[0].length, m.index! + m[0].length + 90))) continue;
      const usd = Math.round(num(m[1] ?? m[3] ?? m[5] ?? m[7] ?? m[9]) * unitMult(m[2] ?? m[4] ?? m[6] ?? m[8] ?? m[10]));
      if (usd >= 1e6 && usd <= MAX_DEAL_VALUE) return { usd, kind: "transaction" };
    }
  }
  const upfront = top ? upfrontAmount(t) : 0;
  // ("representing a total equity value of approximately $129 million at closing": Mersana.)
  const named = top && upfront ? new RegExp(String.raw`\bequity\s+value\s+of\s+${ABOUT}(?:US)?\$\s?${String(upfront / 1e6).replace(".", "\\.")}(?:\.0+)?\s*million\b`, "i").test(t) : false;
  return upfront >= 1e6 && upfront >= top * 0.1 && upfront < top ? { usd: upfront, kind: named ? "equity" : "transaction" } : null;
}

/**
 * Another currency before the dollar figure: "for £120 million, or approximately $158,700,000" (Alamo Group / Econ
 * Engineering), "for an aggregate purchase price of approximately €16.0 million ($18.0 million)" (Climb / NeoVAD).
 */
const FOREIGN_FIRST = String.raw`(?:(?:${String.fromCharCode(0x20ac)}|${String.fromCharCode(0xa3)}|${String.fromCharCode(0xa5)}|(?:EUR|GBP|CHF|JPY|SEK|NOK|DKK|CAD|AUD)\s?|(?:C|CA|A|AU)\$)\s?\d{1,4}(?:,\d{3})*(?:\.\d{1,3})?\s*(?:billion|million|bn|mm|mn|m|B|M)?\b\s*,?\s*(?:or\s+)?\(?\s*(?:approximately\s+|about\s+)?)`;
/**
 * "acquired Widget Co. … for $185 million": a name may end in an abbreviation before its defined term ("Hughes Brothers
 * Construction Inc. ("Hughes Brothers"), a leading … contractor, for $357.5 million"), and the dollars may be written in
 * full ("$158,700,000").
 */
const STOCK_WORDS = String.raw`(?:[A-Z][\w&.'’-]*\s+){0,3}(?:common\s+|ordinary\s+)?(?:stock|shares|units|equity)\b`;
const LEG_AMOUNT = String.raw`(?:approximately\s+|about\s+)?(?:US)?\$\s?(\d{1,4}(?:,\d{3})*(?:\.\d{1,3})?)\s*(billion|million)\b`;
const OTHER_LEG = new RegExp(String.raw`^\s*in\s+cash\s*(?:,[^,;.$]{0,60})?,?\s*(?:and|plus)\s+${LEG_AMOUNT}\s+(?:in|of|worth\s+of)\s+${STOCK_WORDS}|^\s*(?:in|of)\s+${STOCK_WORDS}\s*,?\s*(?:and|plus)\s+${LEG_AMOUNT}\s+in\s+cash\b`, "i");
const SHARE_LEG = /^\s*(?:(?:in|of)\s+)?cash\s*(?:paid\s+at\s+closing\s*)?,?\s*(?:and|plus)?\s*(?:approximately\s+|up\s+to\s+)?[\d,.]+(?:\s*(?:million|billion))?\s+(?:[A-Z][\w&.'’-]*\s+){0,3}(?:common\s+|ordinary\s+)?(?:shares|units)\b/i;
/** The verb, for a release ("purchase Plasti-Fab for $259.5 million"). In an Item 1.01 it is a side agreement: Intcomex's $3,000,000 option on Brightpoint, GFL's $835M divestiture beside Waste Management / Advanced Disposal, the Gulf LNG interest beside Arc Logistics. */
const PURCHASE_VERB = String.raw`|purchas(?:e|es|ed|ing)(?=\s+(?!by\b|agreements?\b|prices?\b|rights?\b|shares?\b|warrants?\b|of\b|notes?\b|units?\b))`;
const priceFor = (VERB: string) =>
  new RegExp(
    String.raw`\b(?:acquir\w*|acquisition of|acquisition(?=,\s)|purchase of${VERB})\b(?:[^.;]|\.(?=,|\s+[a-z])|\.(?=[a-z]{2,4}\b)|(?<=\b[A-Z])\.(?=[A-Z]\.)|(?<=\bwww)\.|(?<=\bU\.S)\.(?=-)|(?<=\b(?:Inc|Corp|Co|Ltd|Bros|L\.P))\.(?=\s*[(,])){0,220}?\bfor\s+(?:(?:an?\s+)?(?:(?:total|aggregate|gross)\s+){0,2}(?:cash\s+)?(?:purchase price|consideration|payments?)\s+of\s+|consideration\s+consisting\s+of\s+|a\s+total\s+of\s+|an?\s+(?:all[- ])?cash\s+transaction\s+of\s+)?(?:approximately\s+|about\s+)?${FOREIGN_FIRST}?(?:US\$|USD\$|\$|USD\s?)\s?(?:(\d{1,4}(?:,\d{3})*(?:\.\d{1,3})?)\s*(billion|million|bn|mm|mn|B|M)\b|(\d{1,3}(?:,\d{3}){2,})(?!,?\d|\.\d|\s*(?:billion|million|bn|mm|mn)\b))(?!\s*(?:per share|a share))(?!\s*\(?\s*(?:CAD|CDN|AUD|NZD|HKD|SGD|MXN|EUR|GBP|CHF|JPY)\b)`,
    "gi",
  );
const PRICE_FOR = priceFor(PURCHASE_VERB);
const PRICE_FOR_AGREEMENT = priceFor("");

/**
 * `forStock` is the text the stock and mixed tests read: employee-award sentences are left out of it (their conversion
 * into the buyer's stock is not the holders' price), but not out of the cash test ("Cisco will pay $76 per share in cash
 * … and assume outstanding equity awards": Sourcefire).
 */
/** ", which Sarcos expects to fund with cash on hand," and ", funded through borrowings under Orion's credit facility;" sit between a deal's legs. */
const noFunding = (s: string) => s.replace(/,\s*(?:which\s+[^,;.]{0,80}?\bfund\w*|(?:to be\s+|expected to be\s+)?funded)\b[^,;.]*[,;]/gi, ", ");

// A statement of the whole price in cash, which only its own sentence can confirm.
// (Also "for approximately US$181 million (A$259 million) in cash": Franklin Electric / Challenge Pumps.)
const CASH_STATED = /\bfor\s+(?:approximately\s+|about\s+)?(?:US)?\$\s?\d[\d.,]*\s*(?:million|billion)(?:\s*\([^()]{1,40}\))?\s+in\s+cash\b|\b(?:consist\w*|comprised)\s+of\s+cash\b(?!\s+on\s+hand)|\b(?:consideration|(?:purchase|acquisition)\s+price)\b[^.]{0,120}?\$\s?\d(?:[^.]|\.(?=\d)){0,120}?\b(?:paid|payable)\s+in\s+cash\b/gi;
const SENTENCE_STOP = /(?<!\b(?:Inc|Corp|Co|Ltd|L\.P|U\.S|No|Mr|Ms|Dr))\.(?=\s+["“(]?[A-Z]|\s*$)|;(?=\s+[A-Z])|\s[•●▪◦§]\s|\s-\s/;
// Not "a better way to buy and sell used vehicles, today announced … to acquire" (Vroom), "best-selling" (Dave's Killer Bread).
const SIDE_DEAL = /(?<![-\w])(?:sell|sells|sold|selling|sale\s+of|divest\w*)\b(?![^]*\b(?:acquir\w*|purchas\w*|buy\w*)\b)|\b(?:separate|first|second)\s+transaction\b/i;
const IN_FINANCING = /\b(?:financ\w*|fund\w*|proceeds)\b/i;
const A_SECURITY = /\b(?:stock|shares?|ADSs?|warrants?)\b(?![- ](?:units?|awards?|options?|based|purchase\s+agreement|exchange|price|split|outstanding))|\b(?:common|partnership|limited\s+partner)\s+units\b|\bin\s+(?:\w+\s+)?equity\b(?![- ](?:awards?|value))/i;
const NOT_A_LEG = /\b(?:earn-?outs?|additional\s+consideration|contingent|milestones?|potential|performance|awards?|RSUs?|retention|employees?|management|financ\w*|fund\w*|owned|owns|held|outstanding|repurchas\w*|concurrent\w*|private\s+placement|offering|convertible|dividends?|book)\b|\bper\s+(?:[\w-]+\s+){0,3}$/i;
const SELLER_PAPER = /(?<!\bproceeds\s+(?:of|from)\s+(?:an?\s+)?(?:[\w-]+\s+){0,3})(?:\b(?:seller|promissory|convertible|subordinated|\w+-year(?:\s+secured)?)\s+(?:notes?|debentures?)\b|\bdebentures?\b|\bnotes?\s+payable\b)/i;
/** Is `part` naming another leg of the price, or only an earn-out, employees' awards, the financing or a per-share figure? */
function namesASecurity(part: string, lead = ""): boolean {
  const re = new RegExp(A_SECURITY.source, "gi");
  const whole = lead + part;
  for (const m of part.matchAll(re)) {
    const at = lead.length + m.index!;
    if (!NOT_A_LEG.test(whole.slice(Math.max(0, at - 120), at))) return true;
  }
  return false;
}
/**
 * "for $480 million in cash", "consisting of cash", "$160 million, paid in cash": is the cash the whole price, one leg of
 * it (DoorDash / Caviar: "for $410 million in cash and DoorDash preferred stock"), or some other deal's (Nexstar: "to sell
 * five stations … for $115 million in cash")? "cash" counts as the price, "mixed" names shares or warrants beside it,
 * "blank" names seller paper or a choice of cash or stock, null when nothing says.
 */
function statedCash(t: string): "cash" | "mixed" | "blank" | null {
  for (const m of t.matchAll(CASH_STATED)) {
    const before = t.slice(Math.max(0, m.index! - 400), m.index!).split(SENTENCE_STOP).pop() ?? "";
    if (SIDE_DEAL.test(before)) continue;
    // ("Financial instruments … consist of cash", "total liquidity consisting of cash": only a price consists of its legs.)
    if (/^(?:consist|comprised)/i.test(m[0]) && (IN_FINANCING.test(before) || !/\b(?:consideration|(?:purchase|acquisition)\s+price|transactions?\s+value|acquir\w*)\b/i.test(before))) continue;
    const end = m.index! + m[0].length;
    const after = t.slice(end, end + 700);
    const stop = after.search(SENTENCE_STOP);
    const rest = (stop >= 0 ? after.slice(0, stop) : after).slice(0, 300);
    // The other leg in the next sentence, when it says so: "In addition, $2.75M of the consideration will be paid in the
    // form of restricted … common stock" (omniQ / Tadiran).
    const next = stop >= 0 ? /^[.;]\s+(?:In addition|Additionally|The remainder|The balance|[^.]{0,40}\bwill\s+also\s+(?:issue|receive|pay)\b)(?:[^.]|\.(?=\d))*/i.exec(after.slice(stop))?.[0] ?? "" : "";
    if (/^\s*or\s+(?:[A-Z][\w&.'’-]*\s+){0,3}(?:common\s+)?(?:stock|shares)\b/.test(rest)) return "blank";
    if (namesASecurity(rest, m[0]) || namesASecurity(next)) return "mixed";
    if (SELLER_PAPER.test(rest)) return "blank";
    return "cash";
  }
  return null;
}

function classifyConsideration(t: string, offer = false, forStock = t): Consideration | null {
  const stated = statedCash(t);
  const cash =
    // "$148.50 per Biohaven share in cash", "$66.00 per Ordinary Share and ADS in Cash" (Talend)
    /all[- ]cash|per share in cash|\$\s?\d[\d.,]*\s*(?:per (?:\w+\s+){0,3}?share(?:\s+and\s+ADS)?\s*,?\s*)?in cash|cash consideration|in cash for each|cash tender offer|net to the (?:seller|holder)s?(?: thereof)? in cash|(?<!contingent )(?:total |aggregate )?cash purchase price|\b(?:an?|the) cash transaction|\bterms\s+of\s+the\s+(?:transaction|acquisition|merger|deal)\s+include\s+a\s+cash\s+payment\b|\bin upfront cash\b|\b(?:remainder|balance|rest)\s+of\s+the\s+(?:purchase price|consideration)\b[^.;]{0,40}?\b(?:payable|paid)\s+in\s+cash\b|\b(?:the\s+)?(?:remaining|balance)\s+(?:of\s+the\s+)?cash\s+portion\s+of\s+the\s+(?:purchase\s+price|consideration)\b/i.test(t) ||
    stated === "cash" ||
    // The consideration in amounts: "total consideration … will consist of approximately $1.89 billion of cash … and $82
    // million in equity" (Tradeweb / Trumid).
    // Not its financing: "the additional consideration … would be financed with an additional $25.0 million in equity"
    // (Plato's bid for Renaissance Learning).
    // (Also "$335 million cash", "acquisition price", a leg further on or after a semicolon: "consisting of approximately
    // $425 million in cash, subject to customary adjustments for …, and …"; never cash that buys out options.)
    // (And full dollars, "$625,000 cash", or the rest "payable in cash": "The remainder of the purchase price will be paid
    // in cash".)
    // (Not what the total is "inclusive of": "approximately $54 million in cash and 2.5 million Sucampo shares … held by
    // R-Tech Ueno", the target's own holdings.)
    /\b(?:consideration|(?:purchase|acquisition) price)\b(?:(?!financ|fund|inclusive)[^.]|\.(?=\d)){0,250}?(?:\$\s?\d[\d.,]*(?:\s*(?:million|billion))?\s+(?:(?:in|of)\s+)?cash\b(?!\s+(?:flow|equivalents|balance)|\s+to\s+(?:cash\s+out|settle|holders\s+of\s+(?:stock\s+)?options))|\b(?:remainder|balance|rest)\b[^.;]{0,60}?\b(?:payable|paid)\s+in\s+cash\b|\$\s?\d[\d.,]*(?:\s*(?:million|billion))?\s+(?:will\s+be\s+)?(?:payable|paid)\s+in\s+cash\b)/i.test(t) ||
    // In the sentence saying what holders get only: "£4.39 ($7.06) in cash", "the right to receive cash in an amount
    // equal to the Offer Price" (Cerner). Not "$80 million in cash": a lump sum there is often a CVR or one part of a
    // merger of equals, and elsewhere the balance sheet.
    // (Also "1.5 shares of MITT common stock … and a cash payment from Angelo Gordon"; not one for fractional shares.)
    (offer && /\breceive,\s+in\s+cash,|\bamount\s+in\s+cash\s+equal\s+to\s+\$|\breceive\s+the\s+(?:[A-Z][\w-]*\s+){1,3}(?:Price|Amount|Consideration)\s+in\s+cash\b(?!\s+and\b)|\d\)\s+in cash|\b(?:and|plus)\s+a\s+cash\s+payment\b(?!\s+(?:in\s+lieu|for\s+(?:any\s+|the\s+)?fraction))|\breceive\s+(?:an\s+amount\s+in\s+)?cash\b(?!\s+and\b)(?!\s+in\s+lieu)|\breceive\s+the\s+(?:Offer Price|Merger Consideration|Per Share (?:Merger )?(?:Amount|Consideration|Price))\s*,?\s+(?:net\s+to\s+the\s+holder\s+)?in\s+cash\b(?!\s+and\b)|\breceive\s+an?\s+(?:upfront\s+)?cash\s+payment\s+(?:of\s+(?:approximately\s+|about\s+)?\$|equal\s+to\s+an?\s+[\d.]+%\s+premium)|\b(?:one-time|upfront|special)\s+cash\s+payment\s+of\s+(?:approximately\s+|about\s+)?\$[\d.,]+\s+(?:per|for each)\b/i.test(t));
  const stock =
    // "$5 million of the purchase price will be payable in newly issued shares of Kewaunee's common stock" (Nycom).
    /\$\s?\d[\d.,]*(?:\s*(?:million|billion))?\s+of\s+the\s+(?:purchase\s+price|consideration)\s+(?:will\s+be|is|was|shall\s+be)\s+(?:payable|paid|issued)\s+in\s+(?:the\s+form\s+of\s+)?(?:newly[- ]issued\s+)?(?:shares|common\s+stock)\b/i.test(forStock) ||
    // Not "available to all stockholders" (Sequenom) nor a count tendered or outstanding ("35,852,857 shares of Audentes
    // common stock were validly tendered"); an aggregate count paid counts ("will receive 30,700,000 shares of HF common
    // stock").
    // (Not an offering's or a conversion rate's count: "a public offering of 11,075,000 shares of common stock", "a
    // conversion rate of 166.11 shares of common stock per $1,000 of accreted value".)
    /\ball[- ]stock\b(?!holder)|stock[- ]for[- ]stock|exchange ratio|shares? of [\w&.'’ ]{1,60}?(?:common stock|common shares|ordinary shares)? for each|(?<![\d,.])(?<!\boffering of\s)(?<!\brate of\s)(?<!\b(?:owned|owns|own|holds?|held|beneficially\s+own\w*)\s+(?:approximately\s+|about\s+)?)\b(?:\d{1,3}(?:,\d{3})+|\d+(?:\.\d+)?) (?:restricted )?(?:shares|ordinary shares|common shares) of\b(?![^.;]{0,60}?\b(?:were|are|have been|had been)\s+(?:validly\s+)?(?:tendered|issued and outstanding|outstanding))(?![^.;]{0,40}?\bper\s+\$)(?![^.;]{0,120}?\b(?:retention|holdback)\b)|in (?:\w+ )?(?:common )?stock of|per share in stock/i.test(forStock) ||
    // "one Union Pacific common share and $88.82 in cash", "0.5 Acme ADSs", "one ListCo Share and $5.00 in cash" (a count
    // of shares, not a $ price per share)
    // Not a tender's top-up threshold: "constitutes one Share more than 90% of the outstanding Shares", "one share of
    // Common Stock more than 80%". Nor the merger sub's own shares: "… will be converted into and become one share of
    // common stock of the surviving corporation" (Revance). Nor an ADS ratio: "(each ADS representing one ordinary
    // share)" (Talend).
    // (… nor across a par value: "one share of common stock, par value $0.01 per share, of the Surviving Corporation"
    // (Surgery Partners, a cash deal), "… of the Webster Subsidiary" (Webster's reincorporation step before Santander's
    // share exchange); the period in "$0.01" ended the old look-ahead.)
    // (Also a ratio with no leading zero, ".30 shares of CenterState's common stock", and units: "1.3 Enterprise common
    // units".)
    /(?<![$#\d.,]\s?)(?<!\bNo\.\s?)(?<!\brepresent(?:s|ing)\s)(?:\b(?:one|two|three|\d+\.\d+|\d+)|(?<=\s)\.\d+)\s+(?:[A-Z][\w&.'’-]*\s+){0,4}(?:common\s+|ordinary\s+)?(?:[Ss]hares?|ADSs?|(?<=[Cc]ommon\s)[Uu]nits?)\b(?!\s+(?:outstanding\w*|repurchas\w*|points?|a|an|the|their|our|its)\b|[^.;]{0,40}?\b(?:more|less|fewer) than\b|[^;]{0,70}?\bof (?:the )?(?:[A-Z][\w&.'’-]*\s+){0,2}(?:[Ss]urviving|[Ss]ubsidiary)\b)/.test(forStock) ||
    // An exchange ratio before legal words: "3.8721 fully paid and non-assessable Parent Shares" (Penumbra).
    // Not "0.640 KMI warrants per share", nor a share count ("2.785 million shares").
    /(?<![$\d.,]\s?)\b\d+\.\d{3,4}\s+(?!million|billion)(?:validly\s+issued,\s+)?(?:[\w&.'’-]+\s+){0,6}?(?<!\bper\s)(?:[Ss]hares?|ADSs?)\b/.test(forStock) ||
    // (Or alone: "converted into the right to receive a number of shares of Class A common stock of SoundHound … equal to …": LivePerson.)
    (offer && /\b(?:(?:and|or|plus)\s+(?:\([a-z0-9]{1,4}\)\s+)?|(?:right to|will|entitled to)\s+receive\s+)(?:a\s+number\s+of\s+(?:[A-Z][\w&.'’-]*\s+){0,3}(?:common\s+|ordinary\s+)?shares\s+of\b|a\s+fraction\s+of\s+(?:a|one)\s+share\s+of\b)/i.test(forStock)) ||
    // "the right to receive 0.70 of a fully paid and nonassessable share of Martin Marietta common stock" (TXI)
    /(?<![$\d.,]\s?)\b\d*\.\d+\s+of\s+(?:a|one)\s+(?:fully[- ]paid\s+(?:and\s+)?non-?assessable\s+)?(?:[A-Z][\w&.'’-]*\s+){0,3}(?:common\s+|ordinary\s+)?(?:share|ADS)\b/i.test(forStock) ||
    // "… and $82 million in equity" (Trumid), and in what holders receive, a share count: "a cash payment of $350
    // million and 5 million shares of RadNet, Inc. common stock" (ONRAD; elsewhere "5 million shares" is often a buyback).
    // (Also "worth of" / "equivalent of", units, "acquisition price"; not the target's book equity the price is set on,
    // "a premium on $336 million of core tangible common equity", nor employees' awards, "$20 million in restricted stock
    // to certain employee equity holders".)
    /\b(?:consideration|(?:purchase|acquisition) price)\b(?:(?!financ|fund|employee|award|inclusive)[^.]|\.(?=\d)){0,250}?(?<!\bon\s)\$\s?\d[\d.,]*\s*(?:million|billion)\s+(?:in|of|worth\s+of|equivalent\s+of|in\s+value\s+of)\s+(?:(?!(?:cash|for|and|or|the|of|with|plus|to|core|tangible|book)\b)[\w&.,'’-]+\s+){0,6}?(?:equity|stock|shares|units)\b(?!\s+value\b)(?![^;]{0,220}?\bgranted\s+as\s+awards?\b)(?![^.;]{0,40}\b(?:employees?|members of (?:senior )?management|management team|officers|award holders|equity holders)\b)/i.test(noFunding(forStock)) ||
    // "consisting of shares of Twist common stock and up to $10 million in cash", "in the form of shares of Class A Common Stock of Okta".
    /\b(?:consideration|(?:purchase|acquisition) price)\b(?:(?!financ|fund|inclusive)[^.]|\.(?=\d)){0,250}?\b(?:consist\w*\s+of|comprised\s+of|in\s+the\s+form\s+of)\s+(?:(?:newly[- ]issued|unregistered)\s+)?shares\s+of\b|(?<!\bearn-?outs?\b(?:[^.;]|\.(?=\d)){0,200})\b(?:consideration|(?:purchase|acquisition) price)\b[^.]{0,120}?\$\s?\d(?:[^.]|\.(?=\d)){0,200}?\b(?:payable|paid)\s+in\s+shares\s+of\b/i.test(forStock) ||
    // "The transaction consideration will consist of approximately 117.3 million shares of Diamondback common stock and
    // $8 billion of cash" (Endeavor). A count of shares of a stock, never a dollar amount ("an aggregate of up to
    // approximately $309.6 million excluding shares held by Lilly") nor the count the price is worked out on ("$294
    // million (which consists of approximately 35.9 million shares, inclusive of all shares …)": HealthGrades).
    // ("43.8 million Talos shares and $212.5 million in cash" counts; "35.9 million shares, inclusive of …" doesn't.)
    // (A count may follow a comma: "$136 million in cash, 3.14 million shares of Comverse's common stock".)
    /\b(?:[Cc]onsideration|(?:[Pp]urchase|[Aa]cquisition) [Pp]rice)\b(?:(?!financ|fund|inclusive)[^.]|\.(?=\d)){0,250}?(?<![$\d.]\s?)(?<!\d,)(?<!\beach of (?:the )?(?:approximately |about )?)\b\d+(?:\.\d+)?\s+million\s+(?:newly[- ]issued\s+)?(?:[A-Z][\w&.'’-]*\s+){0,3}?(?:common\s+|ordinary\s+)?(?:shares|units)\b(?!\s*[,)])(?![^.;]{0,40}?\b(?:outstanding|tendered|repurchased|issued and|already owned|owned by|held by)\b)/.test(noFunding(forStock)) ||
    // "… will receive a cash payment equal to … and shares of BSPRT common stock" (Capstead)
    // (After the payment, never the excluded shares: "(subject to certain exceptions, including shares of Common Stock owned
    // by the Company … and shares of Common Stock owned by stockholders who have … demanded appraisal)", iRobot.)
    // "newly-issued stock valued at $217 million", and in what holders receive "$30 million in Intrexon common stock".
    // (Issued stock only: "All-Cash Transaction For $25 Per Share of Common Stock Valued at Approximately $5.8 Billion".)
    /\b(?:newly[- ]issued|issued|new)\s+(?:common\s+)?stock\s+valued\s+at\s+(?:approximately\s+)?\$\s?\d/i.test(forStock) ||
    (offer && /\$\s?\d[\d.,]*\s*(?:million|billion)\s+(?:in|of)\s+(?:[A-Z][\w&.'’-]*\s+){1,4}(?:common\s+)?(?:stock|shares)\b/.test(forStock)) ||
    (offer && /\$\s?\d[\d.,]*\s+[Pp]er\s+(?:[A-Z][\w&.'’-]*\s+){0,4}[Ss]hare\s+in\s+(?:[A-Z][\w&.'’-]*\s+){1,4}?(?:[Cc]ommon\s+)?[Ss]tock\b/.test(forStock)) ||
    // The stock leg in dollars: "$10.00 in cash and $13.00 in shares of Acuren common stock", "$5.85 per share in cash and $5.40
    // per share in Clearwater Class A Common Stock", and a ratio before a long name: "$38.85 in cash and 0.49707 of a Brookfield …".
    (offer && /\bin\s+cash\b[^.;$]{0,40}?\b(?:and|plus)\s+\$\s?\d[\d.,]*\s+(?:per\s+\w+\s+)?(?:in|of|worth\s+of)\s+[^.;$]{0,90}?\b(?:shares|stock|units)\b/i.test(forStock)) ||
    // both legs per share, whoever's sentence: "$7.75 per share in cash plus $3.75 per share in NorthStar Realty stock" (a deck with no "will receive").
    (/\bper\s+\w+\s+in\s+cash\s+(?:and|plus)\s+\$\s?\d[\d.,]*\s+per\s+\w+\s+(?:in|of)\s+[^.;$]{0,90}?\b(?:shares|stock|units)\b/i.test(forStock)) ||
    (offer && /\bin\s+cash\s+(?:and|plus)\s+\d*\.\d{2,}\s+of\s+(?:a|one)\s+[A-Z]/.test(forStock)) ||
    (offer && /\$\s?\d[\d.,]*(?:\s*(?:million|billion))?\s+in\s+shares\s+of\b|(?<![$\d.,]\s?)\b\d*\.\d+\s+of\s+(?:a|an|one)\s+[^;]{0,120}?\b(?:share|ADS|[Cc]ommon\s+[Uu]nit)\b|(?<![$\d.,]\s?)\b\d*\.\d{2,}\s+of\s+(?:[A-Z][\w&.'’-]*\s+){1,3}common\s+(?:stock|shares)\b/.test(forStock)) ||
    // (Nor the target's own spin-off handed out beside the cash: "$24.25 in Cash plus Shares of Bluerock Homes Trust, …
    // Spin-Off".)
    (offer && /\b(?:cash|payment|\$[\d.,]+(?:\s*(?:million|billion))?)\b(?:[^.;()]|\.(?=\d)){0,120}?\b(?:and|plus)\s+(?:newly[- ]issued\s+)?shares\s+of\b(?!(?:[^.;]|(?<=\b(?:Inc|Corp|Ltd))\.){0,120}\bspin-?off\b)/i.test(forStock)) ||
    // (Not the count outstanding: "$85.00 in cash in return for each of the approximately 9.1 million shares outstanding".)
    // "between 50% and 75% of the total consideration in the Company's common stock and the remainder will be paid in cash"
    /\b\d{1,3}%\s+of\s+the\s+(?:total\s+|aggregate\s+)?(?:merger\s+)?consideration\s+in\s+(?:[\w'’]+\s+){0,3}(?:common\s+)?(?:stock|shares)\b/i.test(forStock) ||
    (offer && /(?<![$\d.]\s?)(?<!\d,)(?<!\beach of (?:the )?(?:approximately |about )?)\b\d+(?:\.\d+)?\s+(?:million|billion)\s+(?:[A-Z][\w&.'’,-]*\s+){0,4}?(?:common\s+|ordinary\s+)?shares\b(?![^.;]{0,40}?\b(?:outstanding|tendered|repurchased|issued and|already owned|owned by|held by)\b)/.test(forStock));
  // A cash-or-stock election is mixed: "at the election of the holder … 3.8721 Parent Shares … or $374.00 in cash".
  const mixed =
    // (Not a rival's: "superior to the stock and cash proposal from GFI's management and CME", "the $5.25 per share stock
    // and cash transaction announced by CME and GFI".)
    /cash and (?:[\d.]+ )?(?:\w+ )?(?:common )?(?:stock|shares)(?!\s+(?:proposal|offer|bid|transaction\s+announced\s+by)\b)|stock and cash(?!\s+(?:proposal|offer|bid|transaction\s+announced\s+by)\b)|combination of cash and(?!\s+(?:the\s+)?(?:assum\w+|debt|borrow\w*|notes?|proceeds|revolv\w*|bank|new\s+debt)\b)|\bcombination of \(i\)\s+(?:an?\s+)?(?:estimated\s+)?cash\b[^.;]{0,160}\(ii\)[^.;]{0,60}\bshares\b|cash-and-stock|cash and stock|\b(?:cash|stock) election\b/i.test(forStock) ||
    // "a combination of Smith & Wesson equity and cash" (Savage Arms); "up to $378 million in cash, stock, and potential
    // earn-out", "upfront cash, stock and unvested restricted stock units"
    // (Not "(e) Represents non-cash, stock-based compensation expense".) An election between cash and shares is mixed:
    // "At least 70% of the consideration will be paid in cash and Infinera's shareholders can elect to receive up to 30% …
    // in the form of Nokia ADSs".
    // (The election is between cash and shares, never two kinds of equity: "may elect to receive exchangeable shares …
    // instead of the CTGO Shares", "BEPC shares or BEP units"; nor a financing's "issuance of common stock, cash on hand".)
    /\bcombination of [^.;]{0,40}?\b(?:equity|shares|stock)\s+and\s+cash\b|(?<!\bnon-)\bcash,\s+(?:common\s+)?stock\b(?!-)|(?<!\bissuance of (?:common )?)\bstock,\s+cash\b(?!\s+on\s+hand)|\bcash\b[^.;]{0,200}?(?<!\bwarrants?\b[^.;]{0,80})\belect\s+to\s+receive\b[^.;]{0,120}?\b(?:ADSs?|shares|stock)\b|(?<!\bwarrants?\b[^.;]{0,80})\belect\s+to\s+receive\b[^.;]{0,120}?\b(?:(?:ADSs?|shares|stock)\b[^.;]{0,120}?\bcash|cash\b[^.;]{0,80}?\b(?:ADSs?|shares|stock))\b|\bdepending on (?:their|its|the holder['’]s) election\b/i.test(forStock) ||
    // "72% stock (1:1 share) and 28% cash ($88.82/share)" (Union Pacific / Norfolk Southern), "36% cash ($11.25/BLFS
    // share) and 64% stock"
    /\b\d{1,2}% (?:stock|cash)\b(?:[^.;]|\.(?=\d)){0,40}?\b\d{1,2}% (?:stock|cash)\b/i.test(forStock) ||
    (offer && /(?<!\b(?:contingent|deferred|earn-?outs?|milestones?|additional|CVRs?|awards?|options?|warrants?|convertible)\b(?:[^.]|\.(?=\d)){0,200})\b(?:in\s+cash\s+or\s+(?:in\s+)?(?:(?:[A-Z][\w&.'’-]*|common|class|ordinary)\s+){0,6}?(?:shares|stock)\b|(?:shares|stock)\s+or\s+(?:in\s+)?cash\b(?!\s+(?:in\s+lieu|equivalents)))/i.test(forStock)) ||
    /(?<!\b(?:deferred|contingent|earn-?out|additional)\s+)\bconsideration\b(?:(?!contingent|deferred|earn-?out|retention|milestone|CVR|convert)[^.]|\.(?=\d)){0,160}?\b(?:paid|payable)\s+in\s+(?:shares|stock|cash)\b[^.]{0,80}?\bor\s+(?:in\s+)?(?:cash|shares|stock)\b/i.test(forStock) ||
    // "for $250 million in cash and $370 million in Mirum common stock", "for $140 million in cash and 256,984 shares of TFIN" (legs)
    /\bfor\s+(?:approximately\s+|about\s+)?\$\s?\d[\d.,]*\s*(?:million|billion)\s+in\s+cash\s*,?\s*(?:and|plus)\s+(?:approximately\s+|about\s+)?(?:\$\s?\d[\d.,]*\s*(?:million|billion)\s+(?:in|of)\s+|\d[\d,.]*(?:\s*(?:million|billion))?\s+)(?:[A-Z][\w&.'’-]*\s+){0,3}(?:common\s+|ordinary\s+)?(?:stock|shares|units|equity)\b(?!\s+awards?\b)/i.test(forStock) ||
    // "of which 25% will be paid in cash and 75% in shares of 23andMe Class A Common Stock" (Lemonaid)
    /(?<!\bearn-?outs?\b[^.;]{0,60})\b\d{1,3}%\s+(?:will\s+be\s+)?(?:paid\s+)?in\s+cash\s+and\s+\d{1,3}%\s+in\s+(?:shares|stock)\b/i.test(forStock) ||
    // "consisting of stock consideration of $10.11 per share and cash consideration of $1.12 per share", "WMC stockholders
    // will receive a portion of the merger consideration in cash" (AG Mortgage / WMC)
    /\bstock\s+consideration\b(?:[^.;]|\.(?=\d)){0,120}?\bcash\s+consideration\b|\bcash\s+consideration\b(?:[^.;]|\.(?=\d)){0,120}?\bstock\s+consideration\b|(?<!\bmay\s+(?:elect\s+to\s+)?pay\s+a\s+)\b(?:portion|part)\s+of\s+the\s+(?:merger\s+|total\s+|aggregate\s+)?consideration\s+in\s+cash\b/i.test(forStock) ||
    // "for an enterprise value of $13.0 billion, including $7.0 billion cash and assumed liabilities as well as $6.0 billion in equity in the form of 19.0 million Aon shares" (Aon / NFP).
    /\bincluding\s+\$\s?\d[\d.,]*\s*(?:million|billion)\s+(?:in\s+)?cash\b[^.;]{0,80}?\bas\s+well\s+as\s+\$\s?\d[\d.,]*\s*(?:million|billion)\s+in\s+(?:equity|stock|shares)\b/i.test(forStock) ||
    // "Prosperity will issue 3,583,370 shares of Prosperity common stock plus $93.4 million in cash for all outstanding shares of First Bancshares".
    /\bwill\s+issue\s+(?:approximately\s+)?(?:\d{1,3}(?:,\d{3})+|\d+(?:\.\d+)?\s+million)\s+shares\s+of\s+[^.;$]{0,60}?\b(?:common\s+stock|common\s+shares|shares)\s+(?:and|plus)\s+(?:approximately\s+)?\$\s?\d[\d.,]*\s*(?:million|billion)?\s+(?:in\s+)?cash\b/i.test(forStock);
  // A lump sum of cash beside shares in what holders receive: "approximately 65.6 million shares of Bunge stock and
  // approximately US$2.0 billion in cash" (Viterra). Alone, such a sum is often a CVR or one side of a merger of equals.
  const lump = offer && /\$\s?\d[\d.,]*\s*(?:million|billion)\s+(?:(?:in|of)\s+)?cash\b(?!\s+(?:flow|equivalents|balance))/i.test(t);
  if (mixed || stated === "mixed" || (cash && stock) || (lump && stock) || (stock && /\bcash\s+(?:component|portion)\s+of\s+the\s+(?:\w+\s+){0,2}?(?:consideration|purchase price)\b/i.test(t))) return "Mixed";
  if (stated === "blank") return null;
  if (stock) return "Stock";
  if (cash) return "Cash";
  return null;
}

export function extractConsideration(raw: string): Consideration | null {
  // "No fractional shares … will be issued, and holders … will receive cash in lieu of any fractional shares" says
  // nothing about the price (HFF). The clause only: it often ends the holders' own sentence ("… 0.5 shares of Parent
  // common stock, with cash paid in lieu of fractional shares").
  const t = raw.replace(
    /no cash consideration[^.]*|\bno cash,\s+stock\b[^.]*|without (?:any )?cash[^.]*|cash and cash equivalents|no (?:new )?(?:shares|stock) (?:will be|is being) issued[^.]*|\bno fractional shares[^.;]{0,120}?(?:will|shall) be issued[^.;,]*|\bcash\s+(?:will be paid\s+|being paid\s+|paid\s+|payable\s+)?in\s+lieu\s+of\s+(?:any\s+|such\s+|the\s+)?fraction(?:al|s)[^.;,)]*/gi,
    " ",
  );
  // The sentence saying what holders get decides it. Financing talk elsewhere ("funded with cash on hand and new
  // shares") made an all-cash deal (HPE / Juniper) look mixed.
  // (Not the earn-out's sentence: "ImmPACT shareholders will also be eligible to receive contingent consideration
  // consisting of 12.5 million shares of Lyell common stock" came before the upfront cash and shares.)
  // (A contingent value right beside the cash is no earn-out sentence: "(i) $13.00 in cash and (ii) a non-tradeable
  // contingent value right".)
  // (Nor a sub-headline about one part: "WMC Stockholders to Receive Cash Consideration as Part of Merger": AG Mortgage / WMC,
  // 1.5 shares and a cash payment, where it read as cash and the $1.12 cash leg as the offer price.)
  const OFFER_SENTENCE = String.raw`(?:[^.]|\.(?=\d)|(?<=\b(?:Inc|Corp|Co|Ltd|L\.P|U\.S|No))\.)*`;
  const firstOffer = [...t.matchAll(new RegExp(OFFER_SENTENCE + String.raw`\b(?:will receive|would receive|to receive|right to receive|entitled to receive)\b` + OFFER_SENTENCE, "gi"))].map((m) => m[0]).find((s) => {
    const at = s.search(/\b(?:will|would|to) receive\b/i);
    let subject = s.slice(0, at);
    for (let i = 0; i < 4; i++) subject = subject.replace(/\([^()]*\)/g, " ");
    // a quote comparing bids: "Atmel stockholders will receive a much higher cash consideration per share compared to the Dialog deal" (Microchip / Atmel).
    if (/\b(?:higher|greater|superior)\s+(?:cash\s+|stock\s+)?consideration\b/i.test(s.slice(at, at + 80))) return false;
    return !/\b(?:contingent consideration|earn-?outs?|milestone)\b/i.test(subject + " " + s.slice(at, at + 120)) && !/\b(?:warrants?|options?|RSUs?)\b/i.test(subject) && !/\bconsideration\s+as\s+(?:a\s+)?part\s+of\b/i.test(s) && !/\bnew(?:ly formed)? publicly[- ]traded company that (?:retains?|will retain)\b|\bspin-?off\b/i.test(s.slice(at, at + 200));
  });
  // The other leg in the next sentence: "Brown-Forman will receive 31.5 million shares … Brown-Forman will also receive cash consideration of approximately $50 million."
  const nextLeg = firstOffer ? /^\.\s+(?:[^.]|\.(?=\d)){0,120}\bwill\s+also\s+receive\b(?:[^.]|\.(?=\d))*/i.exec(t.slice(t.indexOf(firstOffer) + firstOffer.length, t.indexOf(firstOffer) + firstOffer.length + 500))?.[0] : undefined;
  const offer = nextLeg && !/\b(?:contingent|earn-?outs?|milestone|spin-?off|publicly traded)\b/i.test(nextLeg) ? `${firstOffer} ${nextLeg.replace(/^\.\s+/, "")}` : firstOffer;
  const offerClean = offer?.replace(/\((?:other\s+than|excluding|except\s+for|except)\b(?:[^()]|\((?:[^()]|\([^()]*\))*\))*\)/gi, " ").replace(/\b(?:all|each)\s+(?:of\s+the\s+)?(?:outstanding\s+|issued\s+)*(?:shares?\s+of\s+)?capital\s+stock\s+of\s+(?:Merger\s+Sub|Purchaser|Acquisition\s+Sub)\b[^;.]*/gi, " ");
  // Employee awards converted into the buyer's stock ("… denominated in shares of Oracle's common stock … an exchange
  // ratio determined by dividing the Merger Consideration …") say nothing about what holders get: Cerner read as stock.
  const AWARDS = /\b(?:stock options?|options? to (?:purchase|acquire)|option awards?|replacement awards?|inducement (?:grants?|awards?)|restricted stock|RSUs?|PSUs?|performance (?:share |stock )?units?|(?:deferred )?(?:stock|share) units?(?: awards?)?|equity awards?|compensatory awards?|incentive awards?)\b/i;
  // A sentence about awards names them early; a holders' sentence can run on into them later (Ryland).
  const holders = t.split(/(?<=\.)\s+(?=[A-Z(])/).filter((s) => !AWARDS.test(s.slice(0, 150)) && !/\b(?:registered direct|public|underwritten|secondary|follow-on)\s+offering\b|\bplacement agent\b|^\W*To\s+(?:consummate|finance|fund)\s+the\s+(?:transaction|acquisition|merger|purchase)\b|\bfunding\s+the\s+(?:transaction|acquisition|merger|purchase)\b/i.test(s) && !/\b(?:spin-?off|spincos?|spun[- ]off)\b|\bnew(?:ly formed)? publicly[- ]traded company that (?:retains?|will retain)\b|\bdistribut\w+\s+to\s+(?:its\s+|their\s+)?(?:stock|share|unit)holders\b[^.]{0,160}\bshares\s+of\b/i.test(s)).join(" ");
  // A headline block run on into it, with the combined company's cash: "… will combine with Talaris in an all-stock transaction".
  if (offer && /\ball[- ]stock\s+(?:transaction|merger|deal|combination)\b/i.test(offer) && !/\ball[- ]cash\b|\bcash\s+election\b|\belect\w*\b/i.test(offer)) return "Stock";
  const cashText = t.replace(/(?<=^|[.;]\s)(?:[^.;]{0,30}\b)?[Hh]olders of [^.;]{0,100}?\b(?:stock appreciation rights|warrants?|options?|RSUs?|restricted stock units?|equity awards?)\b[^.;]{0,100}?\b(?:will|shall|would) receive\b[^.;]*[.;]/g, " ");
  return (offerClean && classifyConsideration(offerClean, true)) || classifyConsideration(cashText, false, holders);
}

// ---------------------------------------------------------------------------
// Advisors
// ---------------------------------------------------------------------------

export function extractAdvisors(t: string, acq: string, tgt: string, issuerRole: "acquirer" | "target" | null, tgtTicker: string | null, acqTicker: string | null = null) {
  const acquirerAdvisors: string[] = [];
  const targetAdvisors: string[] = [];
  // A joint buyer's members: "Consortium Led by Global Infrastructure Partners and EQT", "Warburg Pincus and Berkshire Partners".
  const jointParts = /^(?:an?\s+)?consortium\s+led\s+by\s+|\sand\s/i.test(acq) && !/&|\band\s+Co(?:mpany)?\b|\b(?:Inc|LLC|Ltd|Corp|L\.?P|plc)\b\.?$/i.test(acq)
    ? acq.replace(/^(?:an?\s+)?consortium\s+led\s+by\s+/i, "").split(/\s*,\s*(?:and\s+)?|\s+and\s+/).filter((p) => normalizeName(p).length >= 3)
    : [];
  // "ExxonMobil" is Exxon Mobil Corporation: compare without spaces too.
  const squash = (s: string) => normalizeName(s).replace(/\s+/g, "");
  const same = (a: string, b: string) => sameCompany(a, b) || (squash(a).length >= 4 && squash(a) === squash(b));
  // Names the release defines for a party: "Utility Innovation Holdings, Inc., which operates as UtilityInnovation Group
  // ("UIG")" (Vertiv's purchase), "Walgreens Boots Alliance (NASDAQ: WBA) (the "Company" or "WBA")".
  // The defined name must be the party's own, exactly: a shared first word is not enough ("Community Health Systems, Inc.
  // ("CHS")" is not Health Management Associates), nor the other party's name run in front ("by and among Atrion,
  // Nordson Corporation ("Nordson")").
  const defined = [...t.replace(/\((?:NYSE|NASDAQ|Nasdaq|Cboe)[^)]*\)\s*/g, "").matchAll(/((?:[A-Z][\w&.'’-]*,?\s+){1,6})\(([^()]{0,80}?["“][^()]{0,80})\)/g)];
  // It may add a word or descriptors to the party's name ("Western Midstream Partners, LP" ("WES") for Western Midstream,
  // "National Surgical Healthcare" ("NSH")), not a name of its own ("Monroe Capital Income Plus Corporation" ("MCIP") is
  // not Monroe Capital Corporation); a party named longer starts with it ("First Advantage Bancorp" ("FABK")).
  const DESCRIPTOR = /^(?:partners|holdings?|group|company|corporation|bancorp|bancshares|financial|trust|incorporated|enterprises|international|global|usa|us|america|technologies|systems|resources|industries|bank)$/;
  const aliasesOf = (name: string) =>
    defined
      .filter((d) => {
        const run = d[1].trim().replace(/,$/, "").replace(/^.*,\s+(?!(?:Inc|LLC|L\.?\s?P|Ltd|Corp|Co|N\.\s?A|S\.\s?A|plc|PLC|Limited)\b)/, "");
        const words = run.split(/\s+/);
        const x = normalizeName(name);
        const named = (s: string) => {
          if (s.replace(/ /g, "").length < 2 || x.length < 2) return false;
          if (s.replace(/ /g, "") === x.replace(/ /g, "")) return true;
          if (!s.startsWith(`${x} `)) return false;
          const extra = s.slice(x.length + 1).split(" ");
          return extra.length === 1 || extra.every((w) => DESCRIPTOR.test(w));
        };
        const whole = normalizeName(run);
        // A tail of the run only after a header or label in front ("WESTERN MIDSTREAM Western Midstream Partners, LP",
        // "Advisors Acme Corp."): "Beacon Roofing Supply, Inc." is not Roofing Supply Group.
        // (Also after another name's end, "… Corp. CVB Financial Corp." or "FORT MYERS, FL- First Busey Corporation", and the
        // name written twice, "American Industrial Partners American Industrial Partners".)
        const tailOk = (k: number) =>
          k === 0 ||
          /^[A-Z&]{2,}[-:.,]?$|[.:-]$/.test(words[k - 1]) ||
          /^(?:Advis[eo]rs?|About|Today|Contacts?|Exhibit|Release|News|Profile|Overview):?$/i.test(words[k - 1]) ||
          normalizeName(words.slice(0, k).join(" ")).endsWith(normalizeName(words.slice(k).join(" ")));
        return words.some((_, k) => tailOk(k) && named(normalizeName(words.slice(k).join(" ")))) || (whole.split(" ").length >= 2 && x.startsWith(`${whole} `));
      })
      .flatMap((d) => [...d[2].matchAll(/["“]\s*([A-Z][\w&.'’ -]{0,30}?[\w.])\s*,?\s*["”]/g)].map((q) => q[1]))
      .filter((a) => !/^(?:Company|Parent|Merger Sub|Purchaser|Buyer|Transaction|Merger|Agreement|Board)$/i.test(a));
  const [tgtAliases, acqAliases] = [aliasesOf(tgt), aliasesOf(acq)];
  const isAlias = (r: string, aliases: string[]) => aliases.some((a) => r === a || r.startsWith(`${a} `) || r.startsWith(`${a}'`) || r.startsWith(`${a}’`));
  // A company named by the start of a party's name ("Paramount" for Paramount Skydance Corporation) or its defined name.
  const startsName = (short: string, full: string) => {
    const [x, y] = [normalizeName(short), normalizeName(full)];
    return x.length >= 3 && (y === x || y.startsWith(`${x} `));
  };
  const ownerOf = (company: string): "acquirer" | "target" | null => {
    const n = normalizeName(company);
    if (n.length >= 2 && n === normalizeName(acq) && n !== normalizeName(tgt)) return "acquirer";
    if (n.length >= 2 && n === normalizeName(tgt) && n !== normalizeName(acq)) return "target";
    const a = startsName(company, acq) || isAlias(company, acqAliases);
    const b = startsName(company, tgt) || isAlias(company, tgtAliases);
    return a && !b ? "acquirer" : b && !a ? "target" : null;
  };
  // A bare "the Special Committee" is the one the release defines: "a special committee of the board of Vital Holdings (the
  // "Special Committee")". Without a definition, the target's.
  const committeeOf = /special committee[^.()]{0,120}?\bof\s+(?:the\s+)?([A-Z][\w&.'’ -]{2,50}?)\s*(?:board[^.()]{0,30})?\((?:the\s+)?["“]\s*Special Committee/i.exec(t)?.[1];
  const definedCommittee = committeeOf ? ownerOf((committeeOf.split(/\bof\s+(?:the\s+)?/).pop() ?? "").replace(/['’]s?\s*$/, "").trim()) : null;
  // "the Company" is whoever the document defines as it: "The J. M. Smucker Company (the "Company")", in Smucker's own 425.
  // (Not with a merger agreement attached, whose "Company" is the target and whose "Parent" gives it away.)
  const definedCompany = /["“]\s*Parent\s*,?\s*["”]/.test(t) ? undefined : defined.find((d) =>/["“]\s*Company\s*,?\s*["”]/.test(d[2]))?.[1].trim().replace(/,$/, "");
  const companySide = definedCompany ? (same(definedCompany, acq) && !same(definedCompany, tgt) ? "acquirer" : same(definedCompany, tgt) && !same(definedCompany, acq) ? "target" : null) : null;
  /** Whose adviser a recipient ("to Copart", "to the Special Committee of …", "to UIG") is. */
  const partyRole = (r: string): "acquirer" | "target" | null => {
    // A committee's own company decides: "to the Special Committee of the Board of Directors of Paramount" is the
    // buyer's (Paramount / Warner Bros. Discovery), and so is "The ACR Special Committee" (ACR buying Broadmark).
    // (The last "of": "the special committee of independent directors of Zoom", "… of the VMware Board of Directors".)
    const of =
      /\b(?:committee|independent directors)\b.*\bof\s+(?:the\s+)?([A-Z][^,;]*)$/i.exec(r.replace(/\s+Board(?:\s+of\s+Directors)?$/i, ""))?.[1] ??
      /^(?:[Tt]he\s+)?([A-Z][\w&.'’-]*(?:\s+[A-Z][\w&.'’-]*){0,3})\s+(?:Special|Transaction|Independent|Strategic)\s+(?:Review\s+)?Committee\b/.exec(r)?.[1];
    const committee = /special committee|transaction committee|independent directors|strategic (?:review )?committee/i.test(r);
    // Or its name in front, in lower case or a possessive too: "BGC's special committee", "the SmartStop special committee".
    const before = /^(?:[Tt]he\s+)?([A-Z][\w&.'’-]*(?:\s+[A-Z][\w&.'’-]*){0,3}?)(?:['’]s?)?\s+(?:independent\s+)?(?:[Ss]pecial|[Tt]ransaction|[Ii]ndependent|[Ss]trategic|[Cc]onflicts)\s+(?:[Rr]eview\s+)?[Cc]ommittee\b/.exec(r)?.[1];
    const whose = [of, before].find((x) => x && ownerOf(x));
    if (committee && whose) return ownerOf(whose);
    // A name the buyer's own name is inside, and the target's isn't ("First Busey Corporation" for Busey, against First
    // Community: same() matches on the shared first word).
    const has = (name: string, text: string) => {
      const n = normalizeName(name);
      return n.length >= 4 && ` ${normalizeName(text)} `.includes(` ${n} `);
    };
    if (has(acq, r) && !has(tgt, r)) return "acquirer";
    // A ticker as a word (ticker "S" isn't any capital S), and never when the name is the buyer's.
    const ticker = !!tgtTicker && (tgtTicker.length >= 2 ? r.includes(tgtTicker) : new RegExp(`(?:^|[^A-Za-z0-9])${tgtTicker}(?:$|[^A-Za-z0-9])`).test(r)) && !same(r, acq) && !isAlias(r, acqAliases);
    if (committee && definedCommittee) return definedCommittee;
    const boardOf = /\bboard(?:\s+of\s+directors)?\s+of\s+(?:the\s+)?([A-Z][\w&.'’ -]*)$/i.exec(r)?.[1];
    if (!committee && boardOf && !/^company\b/i.test(boardOf)) {
      if (same(boardOf, tgt) || isAlias(boardOf, tgtAliases) || has(tgt, boardOf)) return "target";
      if (same(boardOf, acq) || isAlias(boardOf, acqAliases) || has(acq, boardOf)) return "acquirer";
    }
    if (same(r, tgt) || isAlias(r, tgtAliases) || ticker || committee) return "target";
    if (same(r, acq) || isAlias(r, acqAliases) || jointParts.some((p) => same(r, p) || isAlias(r, aliasesOf(p))) || (/^[a-z]{4,}$/.test(r) && squash(acq).startsWith(r)) || (!!acqTicker && r === acqTicker) || /investor group|buyer|purchaser|parent\b|^(?:investor )?consortium\b/i.test(r)) return "acquirer";
    if (/^(?:the )?company\b|board of directors|^us\b|^we\b/i.test(r)) return companySide ?? issuerRole;
    return null;
  };
  // ("Morgan Stanley and Hogan Lovells are serving as financial and legal advisors, respectively, to Duke Realty.")
  const re = /financial (?:and (?:legal|debt capital markets) )?advis[oe]rs?\b|\bM&A advis[oe]rs?\b|\balso\s+(?:(?:served|serving|acted|acting)\s+as\s+|are\s+|is\s+)?(?:an?\s+)?advis[oe]rs?(?=\s+to\b)/gi;
  let prevEnd = 0;
  // An "Advisors" section heading names whom the lines under it advise: "Herc Advisors Guggenheim Securities, LLC is
  // serving as lead financial advisor … Credit Agricole … is serving as co-financial advisor".
  let heading: { name: string; at: number } | null = null;
  // "… are acting as lead financial advisors to Paramount, and Bank of America Securities, Citi, M. Klein & Company and
  // LionTree Advisors are also acting as financial advisors.": "also" with no recipient is the previous one's.
  let last: { role: "acquirer" | "target"; at: number } | null = null;
  for (const m of t.matchAll(re)) {
    const i = m.index!;
    const pre = t.slice(Math.max(prevEnd, i - 260), i);
    const post = t.slice(i + m[0].length, i + m[0].length + 220);
    // The recipient can end a long list: "UBS Investment Bank is acting as lead financial advisor, Goldman Sachs and J.P.
    // Morgan are acting as co-lead financial advisors, Citi and Wells Fargo …, Davis, Polk & Wardwell LLP is acting as
    // legal counsel and Bass Berry & Sims PLC is acting as healthcare regulatory counsel to Sycamore Partners."
    const postLong = t.slice(i + m[0].length, i + m[0].length + 420);
    prevEnd = i + m[0].length;
    if (/^(?:Financial and Legal|FINANCIAL AND LEGAL)/.test(m[0])) continue;

    // "<Bank> is serving as financial advisor to X" — banks precede the phrase.
    // Only the clause right before the phrase counts (after the last sentence break).
    // (An initial is no sentence end: "Citi, M. Klein & Company and LionTree Advisors". A sentence that opens with the phrase
    // has no clause before it: "… J.P. Morgan Securities LLC and legal advisor is Kirkland & Ellis LLP. Financial advisor to
    // General Parts International Inc. are Wells Fargo Advisors, LLC" credited Advance Auto Parts' banks to General Parts.)
    const clause = pre.split(/(?<![A-Z]\.[A-Z]|\b(?:Co|Inc|Corp|Ltd|L\.P|LLC|No|Mr|Ms|Dr|U\.S|[A-Z]))[.;]\s+(?=[A-Z]|\d{1,2}\s+[A-Z]|$)/).pop() ?? pre;
    // "Citi is acting as Pfizer's financial advisor": the possessive names the recipient (not a bank).
    // (Or a bare apostrophe after an s: "Conatus' financial advisor in the transaction is Oppenheimer & Co., Inc.")
    const possessive = /((?:[A-Z][\w&.’-]*\s+){0,4}?(?:[A-Z]|\b[a-z]{1,3}(?=[A-Z]))[\w&.’-]*?)(?:['’]s|(?<=s)['’])\s+(?:lead\s+|exclusive\s+|sole\s+|co-|joint\s+|independent\s+)*$/.exec(clause);
    // Not the section heading in front: "Advisors AbbVie's financial advisor is Morgan Stanley & Co. LLC".
    const owner = possessive?.[1].replace(/^(?:[\w&.’-]+\s+)*?Advis[oe]rs:?\s+(?=\S)/, "");
    const headed = /(?:^|\s)((?:[A-Z][\w&.'’-]*\s){0,3}?[A-Z][\w&.'’-]*)\s+Advis[oe]rs\s*:?\s+(?=[A-Z])/.exec(clause);
    if (headed && !findBanks(headed[1]).length) heading = { name: headed[1], at: i };
    // A contact list's label is no statement: "Goldman Sachs (financial advisor) Tim Ingrassia, +1 …".
    // ("Deutsche Bank (financial advisor to Warner Chilcott)" is one.) Nor are a broker's own advisers: "welcome the
    // talented financial advisors, their teams and clients to Raymond James".
    if (/\(\s*(?:lead\s+|exclusive\s+|co-)?$/i.test(pre) && /^\s*\)/.test(post)) continue;
    // (A count of them, "1,200 financial advisors"; not a footnote mark, "also served as 2 financial advisors to MetLife".)
    if (/\b(?:talented|experienced|veteran|wealth|retail|\d{2,}[\d,]*)\s+$/i.test(pre) || /^\s*,?\s*(?:their|and their|who)\b/i.test(post)) continue;
    // Banks only from the adviser's own clause: not a parent named beside it ("Greenhill, a Mizuho affiliate"), not one
    // named earlier for another role ("B. Riley FBR, Inc. is acting as capital markets advisor and private placement agent
    // to Trinity, and Raymond James … is acting as Trinity's financial advisor"), not a research-coverage list run in.
    // ("… to Patterson-UTI, while Morgan Stanley is acting as financial advisor to Seventy Seven", and a sentence that ended
    // on an abbreviation: "SunTrust Robinson Humphrey, Inc. Greenhill & Co. is serving as financial advisor".)
    let scan = (possessive ? clause.slice(0, possessive.index) : clause)
      .replace(/^.*(?:,\s*while|\bwhereas)\s+/i, "")
      .replace(/^.*\b(?:is|are)\s+representing\s+[^,;]{1,60},\s*(?:and\s+)?/i, "")
      .replace(/^.*\b(?:Inc|Corp|Ltd|LLC|L\.P)\.\s+(?:\d\s+)?(?!(?:LLC|L\.L\.C|LP|L\.P|Inc|Corp|Ltd|Co)\b)(?=[A-Z][\w&.'’-]*(?:,?\s+(?:and\s+)?[A-Z&][\w&.'’è-]*){0,9},?\s+(?:is|are|was|were|has|have|acted|served|acting|serving)\b)/, "")
      .replace(/,\s+an?\s+(?:[A-Z][\w.&'’-]*\s+){1,3}(?:affiliate|company|subsidiary|member)\b,?/gi, " ")
      .replace(/^.*\b(?:acting|serving|served|acted)\s+as\s+(?:its\s+|the\s+)?(?:exclusive\s+|sole\s+)?(?:capital markets|placement|legal|tax|accounting|regulatory|debt|structuring)\b[^.;]*?(?:,\s*and\s+|;\s*)/i, "");
    // (The list is bullets: "… Raymond James & Associates, Inc. • Robert W. Baird … Additional Information Keefe Bruyette
    // & Woods … served as financial advisor …".)
    if (/research coverage|•/i.test(scan)) scan = /\bAdditional Information\s+([\s\S]*)$/.exec(scan)?.[1] ??(/research coverage/i.test(scan) ? "" : scan.slice(scan.lastIndexOf("•") + 1));
    let banks = findBanks(scan);
    // "Amgen's lead financial advisor … is PJT Partners and its financial advisor is Citigroup": its own bank comes after it,
    // and the clause before holds the bank already credited.
    const itsAfter = /\bits\s*$/i.test(pre) && /^\s*(?:is|are)\b/.test(post);
    if (itsAfter) banks = findBanks(post.split(/(?<![A-Z]\.[A-Z]|\b(?:Co|Inc|Corp|Ltd|L\.P|LLC|No|[A-Z]))[.;]\s+(?=[A-Z]|$)/)[0]);
    // Recipient: "... to Copart", "... and provided a fairness opinion to ACV", "... to H.I.G., and ..."
    // (A name's own period may come first: "… financial advisor to Apex Global Brands Inc., while …".)
    const RECIPIENT = String.raw`(?:to|for),?\s+(?!and\b)(?:the\s+)?((?:[A-Z]\.)+[A-Z]?\.?[^,;]{0,60}?|(?:[^,;.]|\bU\.S\.(?=\s[A-Z])){1,90}?(?:\.com)?)(?=\.?[,;]|\.\s|\.$|\s+(?:and|in connection|on|with|in)\s|$)`;
    let recipientText = new RegExp(String.raw`^\s*(?:and [^,;]{0,90}?\s)?,?\s*(?:respectively\s*,?\s*)?${RECIPIENT}`).exec(post)?.[1] ?? "";
    // The recipient first: "For Clario, Evercore is serving as lead financial advisor and Latham & Watkins as deal counsel."
    if (!recipientText) recipientText = /^\s*(?:For|To)\s+(?:the\s+)?([A-Z][^,;]{1,60}?),\s/.exec(clause)?.[1] ?? "";
    // Otherwise, the recipient named at the end of the same sentence:
    // "Ardea is serving as lead financial advisor, Davis Polk ... and MarshBerry ... to The Baldwin Group."
    // (Or the one it says was advised: "Evercore acted as lead financial advisor, J.P. Morgan Securities LLC also advised
    // Range.")
    // The sentence ends at a period before a capital, a number, "###" or a web address, and after "Inc." too ("… to
    // Crescent Financial Bancshares, Inc. Sandler O'Neill … served as legal counsel to ECB Bancorp, Inc."); the long window
    // only when the sentence runs past the short one. Of its recipients, the first that is a party: a list of one side's
    // advisers and counsel can end with the other side's lawyers (", and Gibson, Dunn … served as counsel to Berkshire
    // Hathaway"), and the first "to" can be no party at all ("leading up to the Proposed Transaction").
    if (!recipientText) {
      const END = /(?<![A-Z]\.[A-Z]|\b(?:Co|Corp|Ltd|L\.P|LLC|U\.S|No|Mr|Ms|Mrs|Dr|[A-Z]))\.\s+(?=[A-Z0-9#]|www\.)/;
      const short = post.split(END)[0];
      const sentence = short.length < post.trimEnd().length - 1 ? short : postLong.split(END)[0];
      const all = [...sentence.matchAll(new RegExp(String.raw`\s${RECIPIENT}`, "g"))].map((x) => x[1]);
      recipientText = all.find((x) => partyRole(x.trim())) ?? all.at(-1) ?? /\badvised\s+(?!by\b)(?:the\s+)?([A-Z][\w&.'’-]*(?:\s+[A-Z][\w&.'’-]*){0,4})/.exec(sentence)?.[1] ?? "";
    }

    if (owner && !findBanks(owner).length) recipientText = owner;
    // "Financial advisors to Clearlake include Morgan Stanley, Goldman Sachs, JP Morgan, …"
    const listed = /^\s*(?:to|for)\s+(?:the\s+)?([^,;.]{1,60}?)\s+(?:include|includes|included|are|were)\s+([^.;]{2,300})/.exec(post);
    if (!banks.length && listed && findBanks(listed[2]).length) {
      banks = findBanks(listed[2]);
      recipientText = listed[1];
    }
    // "Lazard is acting as lead financial advisor with BofA Securities acting as co-advisor …", "ROTH Capital Partners acted
    // as the lead financial advisor to Navarre and Craig-Hallum acted as co-advisor", "Credit Suisse is serving as lead
    // financial advisor to IPC Healthcare and Evercore provided a fairness opinion".
    const co = /^\s*,?\s*(?:to\s+[^,;.]{1,60}?\s+)?(?:with|and)\s+([^,;.]{2,80}?)\s+(?:(?:acting|serving|acted|served)\s+as\s+(?:a\s+)?co-(?:financial\s+)?advis[oe]r|provided\s+(?:a|the)\s+fairness\s+opinion)/.exec(post);
    if (banks.length && co) banks = [...banks, ...findBanks(co[1])];
    // "the Company and its financial advisor, BofA Securities, ..."
    if (!banks.length) {
      // (Not another adviser's own clause after the recipient: "LUMA Securities acted as the financial advisor to Millennial
      // Media and GCA Savvian acted as the financial advisor to Nexage", where the first firm isn't on the bank list.)
      const wide = (/^\s*,?\s*([^,.;]{2,140})/.exec(post)?.[1] ?? "").split(/\b(?:while|whereas)\b/)[0];
      const after = (/^\s*,?\s*(?:to|for)\s/i.test(post) ? wide.split(/\s+and\s+(?=[^,;.]*?\b(?:acted|acting|served|serving|is|was|are|were|has|have|will)\b)/)[0] : wide).slice(0, 60);
      // (Not the recipient's own name: "Perkins Advisors LLC acted as financial advisor to Cowen".)
      banks = /^\s*,?\s*to\s/i.test(post) && findBanks(recipientText.trim().split(/\s+/)[0] ?? "").length ? [] : findBanks(after);
      const itsSubject = /(?:^|[.;]\s+)((?:The\s+)?[A-Z][\w&.'’-]*(?:\s+[A-Z][\w&.'’-]*){0,5})\s+(?:is|are|was|were)\s+represented\b[^.;]*\bits\s*$/.exec(clause)?.[1];
      if (banks.length) recipientText = /\bits\s*$/i.test(pre) ? (itsSubject && !/^(?:The\s+)?Company$/i.test(itsSubject) ? itsSubject : "the Company") : recipientText;
    }
    // "Deutsche Bank acted as lead financial advisor for Grant Thornton Advisors and New Mountain Capital. Other financial advisors included J.P. Morgan, BMO …": the same party's.
    const others = /\bOther\s+$/i.test(pre) ? /^\s*(?:include|includes|included|are|were)\s+(.{2,300})/.exec(post) : null;
    if (others) {
      if (last && i - last.at < 600) (last.role === "acquirer" ? acquirerAdvisors : targetAdvisors).push(...findBanks(others[1].split(/(?<![A-Z]\.[A-Z]|\b(?:Co|Inc|Corp|Ltd|L\.P|LLC|[A-Z]))[.;]\s+(?=[A-Z])/)[0]));
      continue;
    }
    if (!banks.length) continue;
    // "Leidos retained Citi as financial advisor", "Representing Third Coast was Keefe, Bruyette & Woods, …, as financial advisor", "Great Plains was represented by Stephens Inc., as financial advisor".
    if (!recipientText) {
      const said =
        /(?:^|[.;]\s+|\bAdvis[oe]rs\s+)((?:The\s+)?[A-Z][\w&.'’-]*(?:\s+[A-Z][\w&.'’-]*){0,4})\s+(?:retained|engaged)\s+[^.;]{0,80}\bas\s+(?:its\s+|the\s+|an?\s+)?(?:exclusive\s+|sole\s+|lead\s+)?$/.exec(clause)?.[1] ??
        /(?:^|[.;]\s+|\bAdvis[oe]rs\s+)Representing\s+((?:The\s+)?[A-Z][\w&.'’-]*(?:\s+[A-Z][\w&.'’-]*){0,4})\s+(?:was|were)\b/.exec(clause)?.[1] ??
        /(?:^|[.;]\s+|\bAdvis[oe]rs\s+)((?:The\s+)?[A-Z][\w&.'’-]*(?:\s+[A-Z][\w&.'’-]*){0,4})\s+(?:was|were|is|are)\s+represented\s+by\b/.exec(clause)?.[1];
      if (said) recipientText = said;
    }

    let role: "acquirer" | "target" | null = null;
    const r = recipientText.trim();
    // A short form in a possessive: "Bel's financial advisor" (BEL Fuse Inc.), "ANB's" (ANB Holdings, Inc.).
    const short = (a: string, full: string) => {
      const [x, y] = [normalizeName(a), normalizeName(full)];
      return !!possessive && (x.length >= 3 || (x.length === 2 && /^[A-Z]{2}$/.test(a.trim()))) && (y === x || y.startsWith(`${x} `));
    };
    // "its" is the party this sentence is about, when it has named one.
    const sameSentence: boolean = !!last && i - last.at < 600 && !/(?<![A-Z]\.[A-Z]|\b(?:Co|Inc|Corp|Ltd|L\.P|LLC|No|[A-Z]))[.;]\s+(?=[A-Z])/.test(t.slice(last.at, i));
    const itsOwner = itsAfter ? /(?:^|\s)((?:[A-Z][\w&.’-]*\s+){0,4}?[A-Z][\w&.’-]*?)(?:['’]s|(?<=s)['’])\s+(?:[a-z-]+\s+){0,3}advis[eo]rs?\b/.exec(clause)?.[1].replace(/^(?:[\w&.’-]+\s+)*?Advis[oe]rs:?\s+(?=\S)/, "") : undefined;
    if (itsAfter && itsOwner && (startsName(itsOwner, tgt) || startsName(itsOwner, acq) || isAlias(itsOwner, tgtAliases) || isAlias(itsOwner, acqAliases))) role = ownerOf(itsOwner);
    else if (itsAfter && last && sameSentence) role = last.role;
    else if (!r) role = /\bits\s*$/i.test(pre) ? (sameSentence ? last!.role : issuerRole) : null;
    else if (r === owner && short(r, tgt) !== short(r, acq)) role = short(r, tgt) ? "target" : "acquirer";
    else role = partyRole(r);
    // A possessive naming the real buyer while the parsed one is a vehicle ("Acquirer Sub", Amgen's for Horizon).
    if (!role && r && r === owner && isPlaceholderBuyer(acq) && !findBanks(r).length && !same(r, tgt)) role = "acquirer";
    if (!role && heading && i - heading.at < 700) role = same(heading.name, tgt) ? "target" : same(heading.name, acq) ? "acquirer" : null;
    // Also a list running on: "For Olink, J.P. Morgan is serving as lead financial advisor, Goldman Sachs is serving as
    // financial advisor and Baker McKenzie as legal counsel."
    // ("Piper Sandler is serving as the lead financial advisor to ZeroFox and Stifel served as an additional financial advisor.")
    if (!role && !r && last && i - last.at < 600 && (/\balso\b|\badditional\s*$/i.test(clause) || (/^\s*,/.test(pre) && sameSentence))) role = last.role;
    // "UBS Investment Bank is acting as lead buyside financial advisor."
    if (!role && !r) role = /\bbuy[- ]?side\s+$/i.test(pre) ? "acquirer" : /\bsell[- ]?side\s+$/i.test(pre) ? "target" : null;
    // A recipient that is neither party ("to the consortium", "to Mr. Musk"), or none, leaves nothing for an "also" to
    // inherit.
    if (!role) {
      last = null;
      continue;
    }
    last = { role, at: i };
    // Another mandate: "… as financial advisor to the Conflicts Committee in connection with Apollo's corporate governance updates".
    if (/^\s*to\b[^.]{0,90}\bin connection with\b[^.]{0,70}\b(?:governance|restructuring term sheet)\b/i.test(post) && !/\b(?:merger|acquisition|transaction)\b/i.test(post.split(/\.\s/)[0])) continue;
    // "Barclays served as sole financial advisor to ONEOK on the Brazos Midland acquisition … Lazard also served as financial advisor to ONEOK on the minority equity investment."
    // (Not "exclusive financial advisor to HGGC and will also be the left lead arranger on the debt financing": Deutsche Bank on Monotype.)
    if (/^\s*to\b(?:(?!\band\b)[^.]){0,60}\bon the\s+(?:[a-z-]+\s+){0,3}(?:equity investment|financing|private placement|notes offering)\b/i.test(post)) continue;
    (role === "acquirer" ? acquirerAdvisors : targetAdvisors).push(...banks);
  }
  // Banks credited without the words "financial advisor": "QXO is also being advised by Goldman Sachs, Citi, Centerview,
  // Credit Agricole, Wells Fargo and Mizuho." The party starts a sentence or a clause ("…, and TripIt was advised by
  // Deutsche Bank") and never runs back across a period ("… to Chase. KKR is advised by …"); its list stops at the next
  // party's ("Legg Mason was advised by Dechert, LLP and QS Investors was advised by RBC Capital Markets", "… and Oritani
  // by …").
  const SENTENCE_END = /(?<![A-Z]\.[A-Z]|\b(?:Co|Inc|Corp|Ltd|L\.P|LLC|U\.S|No|[A-Z]))\.\s|;/;
  // (A name may hold periods, "PersonalizationMall.com", "Kaleyra S.p.A", "S.T. Specialty Foods", but a word ends in one
  // only as an abbreviation; a page header may run in: "Page 2 of 6 GLOBAL EAGLE ENTERTAINMENT GEE was advised by Citi".)
  // (Also "Plumas was advised in the Transaction by Raymond James & Associates, Inc. as financial advisor": Cornerstone.)
  const WORD = String.raw`(?:[A-Z]|\b[a-z]{1,3}(?=[A-Z]))[\w&'’-]*(?:\.[\w&'’-]+)*(?:(?<=\b(?:Inc|Co|Corp|Ltd|L\.P|[A-Z]))\.)?`;
  for (const m of t.matchAll(new RegExp(String.raw`((?:${WORD}\s+){0,4}?${WORD})\s+(?:is|are|was|were|has been|have been)\s+(?:also\s+)?(?:being\s+)?advised\s+(?:(?:in|on|with respect to|in connection with)\s+(?:the|this)\s+(?:[Tt]ransaction|[Mm]erger|[Aa]cquisition|[Dd]eal)\s+)?by\s+`, "g"))) {
    // The party is the subject's longest tail that names one: "L.L.P. First M&F Corporation" (an abbreviation ended the
    // sentence before), "D.C. The Nashua Bank".
    const words = m[1].replace(/^(?:.*\s)?Advis[eo]rs?:?\s+/, "").split(/\s+/);
    const tails = words.map((_, k) => words.slice(k).join(" ")).filter((s) => normalizeName(s).length >= 3);
    const role = tails.map((s) => partyRole(s)).find(Boolean) ?? null;
    const end = m.index! + m[0].length;
    // The list ends where the next party's "… was advised by" begins, also after an abbreviation's period ("… Phelps
    // Dunbar, L.L.P. First M&F Corporation was advised by …", "Stephens Inc. SBI was advised by …").
    const list = t
      .slice(end, end + 300)
      .split(/\b(?:is|are|was|were|has been|have been)\s+(?:also\s+)?(?:being\s+)?advised\b/)[0]
      .split(SENTENCE_END)[0]
      .split(/\s+(?:and|while|whereas)\s+(?:the\s+)?[A-Z][\w&'’-]*(?:\s+[A-Z][\w&'’-]*){0,4}\s+(?:(?:is|are|was|were|has been|have been)\s+(?:also\s+)?(?:being\s+)?advised|by)\s|,?\s+(?:while|whereas)\s/)[0];
    if (role) (role === "acquirer" ? acquirerAdvisors : targetAdvisors).push(...findBanks(list));
  }
  // "J.P. Morgan Securities LLC also advised Range." (Only the banks of its own clause: "Jefferies LLC served as financial
  // advisor to CECO while William Blair & Company advised Met-Pro".)
  for (const m of t.matchAll(/\s(?:also\s+)?advised\s+(?!by\b)(?:the\s+)?([A-Z][\w&.'’-]*(?:\s+[A-Z][\w&.'’-]*){0,4})/g)) {
    const role = partyRole(m[1]);
    const before = t.slice(Math.max(0, m.index! - 160), m.index!).split(/[;,]\s|\s(?:while|whereas)\s|(?<![A-Z]\.[A-Z]|\b(?:Co|Inc|Corp|Ltd|L\.P|LLC|U\.S|[A-Z]))\.\s+(?=[A-Z])/).pop() ?? "";
    if (role) (role === "acquirer" ? acquirerAdvisors : targetAdvisors).push(...findBanks(before));
  }
  // "Wachtell … is serving as legal advisor to Mechanics Bank with J.P. Morgan Securities LLC serving as its financial advisor",
  // "Debevoise … is acting as legal advisor for CD&R, with Guggenheim Securities LLC acting as its financial advisor".
  // (Not across a sentence: "… legal counsel for Stryker in connection with this transaction. Barclays is serving as Sage's financial advisor".)
  for (const m of t.matchAll(/\blegal\s+(?:counsel|advis[eo]rs?)\s+(?:to|for)\s+(?:the\s+)?([A-Z][\w&'’-]*(?:\s+[A-Z][\w&'’-]*){0,5}),?\s+with\s+((?:[^;.]|(?<=\b[A-Z])\.|(?<=\b(?:Inc|Co))\.){2,120}?)\s+(?:also\s+)?(?:serving|acting)\s+as\s+(?:its|[^.;]{1,30}['’]s?)\s+(?:[a-z-]+\s+)?financial\s+advis[eo]rs?\b/g)) {
    const role = partyRole(m[1]);
    if (!role) continue;
    const banks = findBanks(m[2]);
    (role === "acquirer" ? acquirerAdvisors : targetAdvisors).push(...banks);
    // The main loop may have read "its" as the filer's.
    const other = role === "acquirer" ? targetAdvisors : acquirerAdvisors;
    for (const b of banks) if (other.includes(b)) other.splice(other.indexOf(b), 1);
  }
  // "Morgan Stanley & Co. LLC also provided financial advice to Masimo", "BofA Securities, Citi, and PJT Partners also provided
  // financial advice to Flex", "Barclays Capital Inc. has also provided financial advice to Nuvei", "Centerview Partners LLC
  // also provided strategic and financial advice to Viatris". (Only this sentence's own clause: "Centerview Partners LLC acted
  // as financial advisor to Masimo, and Morgan Stanley …".)
  for (const m of t.matchAll(/\b(?:has\s+)?(?:also\s+)?provided\s+(?:strategic\s+and\s+)?financial\s+advice\s+to\s+(?:the\s+)?([A-Z][\w&'’-]*(?:\s+[A-Z][\w&'’-]*){0,4})/g)) {
    const role = partyRole(m[1]);
    if (!role) continue;
    const sentence = t.slice(Math.max(0, m.index! - 300), m.index!).split(/(?<![A-Z]\.[A-Z]|\b(?:Co|L\.P|No|[A-Z]))\.\s+(?=[A-Z])/).pop() ?? "";
    const own = sentence.replace(/^.*\b(?:acted|acting|served|serving|is|are|was|were)\b[^;]*?,\s*and\s+/, "");
    (role === "acquirer" ? acquirerAdvisors : targetAdvisors).push(...findBanks(own));
  }
  const uniq = (xs: string[]) => [...new Set(xs)];
  return { acquirerAdvisors: uniq(acquirerAdvisors), targetAdvisors: uniq(targetAdvisors) };
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

/**
 * "BOWMAN CONSULTING GROUP LTD." -> "Bowman Consulting Group Ltd." (EDGAR names are often upper-case),
 * without EDGAR's state-of-incorporation tags ("DIODES INC /DEL/", "AMETEK INC/", "SEALED AIR CORP/DE").
 */
export function displayName(raw: string): string {
  const name = raw.replace(/\s*[\\/]\s*[A-Za-z]{2,4}\s*[\\/]?\s*$/, "").replace(/\s*[\\/]\s*$/, "").trim();
  if (name !== name.toUpperCase()) return name;
  // Several words: the shared rules keep acronyms and suffixes ("NORTHSTRIVE FUND II LP" -> "Northstrive Fund II LP").
  if (/\s/.test(name)) return titleCaseCaps(name);
  return name
    .toLowerCase()
    .replace(/\b([a-z])/g, (c) => c.toUpperCase())
    .replace(/\b(Inc|Corp|Co|Ltd|Llc|Lp|Plc|Nv|Sa)\b/g, (s) => (s.length <= 3 && /Llc|Plc/.test(s) ? s.toUpperCase() : s))
    .replace(/\bLlc\b/g, "LLC")
    .replace(/\bPlc\b/g, "plc");
}

export interface PressContext {
  /** Name of the company that filed the document. */
  filerName: string;
  filerTickers: string[];
}

/**
 * The target looks like a private company: no ticker, and the release either calls it privately held
 * or names it with a company suffix ("Widget Co., LLC", "DataLoom, Inc."). Whether it is really
 * unlisted is checked later against the SEC's listed-company file.
 */
export function isPrivateTarget(targetName: string, intro: string, targetTicker: string | null): boolean {
  if (targetTicker) return false;
  const first = targetName.split(/[\s,]+/)[0];
  const at = first.length >= 3 ? intro.indexOf(first) : -1;
  if (at < 0) return false;
  const near = intro.slice(at, at + 260);
  if (/\bprivately[- ]held\b|\bprivately[- ]owned\b|\ba private (?:company|firm)\b|\bfounder[- ]led\b|\bbacked by\b[^.]{0,60}\b(?:private equity|capital|partners)\b/i.test(near)) return true;
  const escaped = targetName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`${escaped},?\\s+(?:Inc|LLC|L\\.L\\.C|Ltd|Limited|Corp|Corporation|GmbH|AG|S\\.A|B\\.V|N\\.V|plc|Co|L\\.P|LP|Pty|SAS|S\\.r\\.l)\\b`).test(intro);
}

const escapeRx = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
// (A unit's name may carry a trademark sign: "MKS Inc.'s Ophir ® Optics Business".)
const PART_WORDS =
  // (And a product line called solutions: "Wilshire Advisors' Risk and Performance Analytics Solutions", Clearwater.)
  /^(?:\s+[\w&.,®™℠-]+){0,5}?\s+(?:business(?:es)?|division|unit|assets|operations|segments?|portfolio|subsidiar(?:y|ies)|product lines?|products|brands?|plants?|facilit(?:y|ies)|stake|interest|properties|rights|patent(?:s|ed)?|proprietary|technolog(?:y|ies)|intellectual property|licen[cs]es?|platforms?|solutions)\b/i;
/** After a possessive: a part of the company ("'s valve unit", "'s Environmental Solutions Business"). */
const PART_OF = { test: (rest: string) => /^\s+[a-z]/.test(rest) || PART_WORDS.test(rest) };

/**
 * "Acme Acquires Honeywell's Aerospace Unit": a carve-out, not a purchase of the named company. A possessive followed
 * by a name is the name itself ("Mama Mary's Pizza Crusts", "Papa Murphy's").
 */
export function isCarveOut(headline: string, intro: string, targetName: string): boolean {
  const own = /(?:['’]s|s['’])(\s.*)$/.exec(targetName);
  if (own && PART_OF.test(own[1])) return true;
  // A company's legal name in the possessive is never a brand, whatever follows: "Dana Incorporated's Off-Highway" (Drive & Motion Systems Business, cut at "Drive").
  // (CRITIC: not a named Media Group, which the existing partOfTarget rule keeps as a deal: IAC / Meredith, rehearsal.test.ts.)
  // (Nor a count of what it has, which is all of it: "Martin Calibration Inc.'s 7 labs", and Transcat "has acquired privately-held Martin Calibration Inc.")
  if (/\b(?:Incorporated|Inc\.?|Corp\.?|Corporation|LLC|Ltd\.?|plc|PLC)['’]s\s(?!\d)(?!(?:[A-Z][\w&-]*\s){0,3}Media Group\b)/.test(targetName)) return true;
  // Assets described in the text: "to acquire Lennar's residential solar platform SunStreet".
  if (new RegExp(`\\bto acquire\\s+${escapeRx(targetName)}['’]s\\s+(?:[a-z][\\w-]*\\s+){1,5}(?:platform|business|unit|division)\\b`).test(intro)) return true;
  // Branches bought from a bank ("… Announce Agreement to Acquire Vision Bank Branch Locations"), a business or a joint
  // venture ("… Remaining Ownership Interest in Mechanical Services Business", "… in Filter Joint Venture with Panasonic").
  if (/\b(?:Branch(?:es| Locations| Offices)?|Business(?:es)?|Joint(?: Venture)?)$/i.test(targetName.trim())) return true;
  // A product under its service or trade mark: "Wilshire Axiom SM" (Clearwater bought "Wilshire Axiom SM, Wilshire Atlas SM,
  // Wilshire Abacus" from Wilshire Advisors).
  if (/(?:\s(?:SM|TM)|[®™℠])$/.test(targetName.trim())) return true;
  // The headline buys a part of the named company: "… Definitive Agreement to Acquire U.S. Operations of Vyant Bio, Inc.
  // Subsidiary" (vivoPharm's US business). ("Operations of" in the text is checked below.)
  if (new RegExp(`\\b(?:operations|business(?:es)?|assets|division|unit)\\s+of\\s+${escapeRx(targetName)}(?:['’]s?)?\\s+(?:subsidiar(?:y|ies)|unit)\\b`, "i").test(headline)) return true;
  // A reporting segment, a division or intellectual property ("Electronics and Software Reportable Business Segment",
  // "Food Production and Processing IP"); a company of that name carries a legal suffix ("… IP Holdings, Inc.").
  // (After another word: Twilio bought a company called Segment.)
  if (/\S\s+(?:Segment|Division|IP|Intellectual Property|Patents|Patent Portfolio|Assets)$/.test(targetName.trim())) return true;
  // A property or a pipeline, not a company: "AC HOTEL MINNEAPOLIS DOWNTOWN", "CHICO HOT SPRINGS RESORT" (DiamondRock), "Lifestyle Office"
  // (Cousins), "West Texas LPG Pipeline System" (ONEOK). Not a company with a legal form, nor "Hotels & Resorts".
  // (A company named so stays: "LaSalle Hotel Properties", "TA Pipeline, LLC", "Bridge Terminal Transport".)
  if (
    !/\b(?:Inc|Corp|Corporation|LLC|L\.?P|Ltd|Limited|Company|Co|Holdings|Group|Trust|plc|N\.V|S\.A|AG|GmbH|Properties|Partners|Investors|REIT|Hospitality|Resorts|Hotels|Entertainment|Gaming)\b\.?/i.test(targetName) &&
    /\b(?:hotel|resort)\b(?![\s\S]*\bcasino)|\S\s+(?:office|offices|office portfolio|portfolio|pipeline system|gathering system)$/i.test(targetName.trim()) &&
    !/\bcasino\b/i.test(targetName)
  )
    return true;
  // Unless the target carries a legal form (a company bought from its owner: "StonePoint Ultimate Holding, LLC … from an affiliate of Sun Capital"):
  if (!/\b(?:Inc|LLC|L\.L\.C|Ltd|Limited|Corp|Corporation|Company|Co|GmbH|AG|S\.A|N\.V|B\.V|plc|LP|L\.P|Holdings|Group|Trust|REIT|Bancorp|Bank|Partners)\.?$/.test(targetName.trim())) {
    const opening = intro.slice(0, 1500);
    // An asset bought with "a": "to acquire a production winery and planted vineyards in Alexander Valley" (Duckhorn's "North Coast Winery and Vineyards").
    // (The deal's own words, not background: "intended to invest the offering proceeds to acquire a portfolio of lodging properties".)
    if (/\b(?:agreement to|agreed to|will)\s+acquire\s+(?:a|an)\s+(?:[a-z][\w-]*,?\s+(?:and\s+)?){0,6}(?:facility|facilities|plant|winery|vineyards?|property|properties|building|campus|vessels?|assets|site|mill|terminal|hotel|ranch|farm|mine|refinery)(?![\w-])/.test(opening)) return true;
    // A product's business bought from its owner: "to acquire the North American BreathTek® business from Otsuka America Pharmaceutical" (Meridian's "Urea Breath Test").
    if (/\bto acquire the\s+(?:[A-Z][\w®™&.-]*\s+){1,6}(?:business|product line|brand|rights)\s+from\s+[A-Z]/.test(opening)) return true;
  }
  const possessive = new RegExp(`${escapeRx(targetName)}['’]s(\\s.{0,80})`).exec(headline);
  if (possessive && PART_OF.test(possessive[1])) return true;
  if (breaksAtPossessive(headline, intro, targetName)) return true;
  // The headline goes on with an asset word right after the name (or a list of them): "… Acquisition of Producing
  // Properties in the Gulf", "… of South32's Bauxite, Alumina, and Aluminum Assets". Only after the verb: "Rouse
  // Properties Reports … Results" names the company. Also a stake ("… Majority Stake in Digital Bank", "… Remaining
  // Public Stake in ONEOK Partners") and technology bought from someone ("… Crypto Technology from Token IQ"; not
  // "Linear Technology", whose name the parser cut, nor "Argotec, a Technology Leader"), and a site bought from someone
  // ("Valero to Acquire Former Houston Refinery from LyondellBasell").
  if (new RegExp(`(?:acquisition of|acquires?|acquired|acquiring)\\s+(?:the\\s+)?${escapeRx(targetName)}(?:,\\s+(?:and\\s+)?[A-Z][\\w&.-]*)*,?\\s+(?:business(?:es)?|division|unit|assets|operations|portfolio|properties|product lines?|rights|production|reserves|acreage|leases|wells|royalt(?:y|ies)|technology\\s+from|(?:refiner(?:y|ies)|plants?|facilit(?:y|ies)|terminals?|mines?|sites?)\\s+from|patents?|stake|interest)\\b`, "i").test(headline)) return true;
  // A project bought, under the adjectives the parser took for its name: "… Completes Acquisition of the World-Class
  // Development-Stage Roughrider Uranium Project From Rio Tinto" (Uranium Energy). Not "… Project Management".
  // (Nor "… Calico Resources Corp. and its Grassy Mountain Gold Project", the company with its project.)
  if (new RegExp(`(?:acquisition of|acquires?|acquired|acquiring)\\s+(?:the\\s+)?${escapeRx(targetName)}\\s+(?!and\\b)(?:[\\w-]+\\s+){0,5}?Projects?(?=\\s+(?:from|in)\\b|\\s*$|\\s*,)`, "i").test(headline)) return true;
  // The unit's own name may stand in between: "… to Acquire the L3Harris Space and Navigation Business".
  // Case matters for the unit's name (capitalised words), so the verb and the business word list both cases.
  if (new RegExp(`(?:[Aa]cquisition [Oo]f|ACQUISITION OF|[Aa]cquires?|ACQUIRES?|[Aa]cquired|ACQUIRED|[Aa]cquiring|ACQUIRING)\\s+(?:the|The|THE)\\s+${escapeRx(targetName)}\\s+(?:[A-Z][\\w&.-]*\\s+(?:and\\s+|AND\\s+|&\\s+)?){1,3}(?:Business(?:es)?|BUSINESS(?:ES)?|Division|DIVISION|Unit|UNIT|Segment|SEGMENT|Operations|OPERATIONS)\\b`).test(headline)) return true;
  const start = intro.slice(0, 1200);
  // Assets bought from the named company: "to acquire DJ Basin crude oil and gas gathering and storage assets from
  // Chevron" (Hess Midstream). Only "assets": "business from Michigan Insurance Company in its pooling agreement" is
  // premiums, and a possessive in the text is often the whole company ("LHC Group's outstanding common stock").
  if (new RegExp(`\\bassets\\s+from\\s+${escapeRx(targetName)}`, "i").test(intro)) return true;
  // (A parenthesis may stand between: "the electrical and electronics (E&E) business (inclusive of the MET Labs certification mark) of Eurofins Scientific SE".)
  // (Not "unit" there: "each issued and outstanding Unit (Common Share and related Series A Preferred Share) of the Company" is Apple REIT Six's whole equity.)
  return (
    new RegExp(`(?:business|division|unit|assets|operations|segment|portfolio)\\s+of\\s+${escapeRx(targetName)}`, "i").test(start) ||
    new RegExp(`(?:business|division|assets|operations|segment|portfolio)\\s*\\([^()]{0,80}\\)\\s+of\\s+${escapeRx(targetName)}`, "i").test(start)
  );
}

/**
 * A headline that breaks off at the possessive ("Allegion to Acquire Stanley Black & Decker's"): the unit follows on the
 * next line, which the release repeats ("… Stanley Black & Decker's Access Technologies Business"). A name can end that
 * way too ("Dave & Buster's Entertainment, Inc."), so the release's own words decide.
 */
function breaksAtPossessive(headline: string, intro: string, targetName: string): boolean {
  const base = targetName.replace(/['’]s$/, "");
  if (!new RegExp(`${escapeRx(base)}['’]s\\s*$`).test(headline)) return false;
  const rest = new RegExp(`${escapeRx(base)}['’]s(\\s.{0,80})`).exec(intro.slice(0, 600));
  return !!rest && PART_OF.test(rest[1]);
}

const NAME_END = /^(?:for|in|at|to|from|with|via|and|or|creating|valued|transaction|deal|acquisition|agreement|merger|subject|following|per)$/i;

/** The headline's name with its possessive kept, when a name follows it: "Mama Mary" → "Mama Mary's Pizza Crusts". */
function withApostrophe(name: string, headline: string): string {
  const m = new RegExp(`(?:^|\\s)${escapeRx(name)}['’]s((?:\\s+[A-Z0-9][\\w&.'’-]*)*)`).exec(headline);
  if (!m || PART_OF.test(headline.slice(m.index + m[0].length - m[1].length))) return name;
  // A count isn't a name: "Transcat acquires Martin Calibration Inc.'s 7 labs" read as "Martin Calibration Inc.'s 7".
  if (/^\s+\d+\b/.test(m[1])) return name;
  const words: string[] = [];
  for (const w of m[1].split(/\s+/).filter(Boolean)) {
    if (NAME_END.test(w)) break;
    words.push(w);
  }
  return [`${name}'s`, ...words].join(" ");
}

const PLACE_BEFORE_NAME = /\b(acquire|acquisition of|acquiring|purchase of)\s+[A-Z][a-z]+(?:\s[A-Z][a-z]+)?,\s+[A-Z][a-z.]+(?:\s[A-Z][a-z]+)?-based\s+/g;
const CD_AND_R_COMMA = /\bClayton,\s+Dubilier\s+(?:&|and)\s+Rice\b/g;
/**
 * A circular the target files with a foreign exchange: "Lucero intends to file an information circular and proxy statement
 * (the "Circular") with the TSX Venture Exchange" (Vitesse). Its only listing, since a US-listed target has resolved before
 * this matters.
 */
export function circularAbroad(flat: string, targetName: string): boolean {
  const first = targetName.replace(/^The\s+/, "").split(/[\s,]+/)[0];
  if (first.length < 3) return false;
  return new RegExp(String.raw`\b${escapeRx(first)}\b[^.]{0,60}?\bintends?\s+to\s+file\s+(?:an?\s+|its\s+)?(?:management\s+)?(?:information\s+)?circular\b[^.]{0,120}?\bwith\s+the\s+(?:TSX\s+Venture\s+Exchange|Toronto\s+Stock\s+Exchange|TSXV?\b)`).test(flat);
}
/**
 * A holder buying the rest: price × all the shares would overstate what's paid (Iberdrola's 18.4% of Avangrid read $13.8B, the Hamm family's last 17% of
 * Continental $27B). "will acquire the remaining 18.4%" gives the share; "all of the outstanding shares not owned by Alden" says only that it's part.
 * Not the second step of a tender ("any shares it does not already own through a second-step merger", "any remaining shares").
 */
export function buyInOf(raw: string): number | true | null {
  const t = flatten(raw).slice(0, 8000);
  const stated = /\b(?:acquire|purchase|buy)\s+the\s+remaining\s+(?:approximately\s+|about\s+|~\s?)?(\d{1,2}(?:\.\d+)?)\s?%/i.exec(t);
  if (stated) return Number(stated[1]);
  const held = /\bown(?:s|ed)?\s+approximately\s+(\d{1,2}(?:\.\d+)?)\s?%\s+of\s+the\s+(?:outstanding|issued)/i.exec(t);
  if (held && Number(held[1]) >= 20 && /\b(?:purchase|acquire)\s+(?:any\s+and\s+)?all\s+of\s+the\s+outstanding\s+shares\b[^.;]{0,120}\bother\s+than\b[^.;]{0,80}\bowned\s+by\b/i.test(t)) return Math.round((100 - Number(held[1])) * 10) / 10;
  for (const m of t.matchAll(/\b(?:acquir\w*|purchas\w*|buy\w*)\b[^.;]{0,110}?\b(?:(?:shares|stock|units|interests?)\b[^.;]{0,60}?\bnot\s+(?:already\s+|currently\s+)?(?:owned|held)\s+by\b|(?:that\s+|which\s+)?it\s+does\s+not\s+(?:already\s+|currently\s+)?own\b)|\b(?:to\s+)?(?:purchase|acquire|buy)\s+remaining\s+shares\s+of\b/gi)) {
    const start = Math.max(t.lastIndexOf(". ", m.index) + 2, m.index - 300, 0);
    const end = t.indexOf(". ", m.index + m[0].length);
    const sentence = t.slice(start, end < 0 ? t.length : end);
    if (/\bsecond[- ]step\b|\btender(?:ed)? (?:offer|in|into)\b|\bfollowing the (?:successful )?(?:closing|completion)\b|\bmajority of\b/i.test(sentence)) continue;
    return true;
  }
  return null;
}

/**
 * A buyer the patterns read as a defined term, from the name that term stands for: "with New Ossen Group Limited, an exempted
 * company … (the "Parent"), and New Ossen Innovation Limited … pursuant to which the Parent will acquire the Company" (Ossen
 * Innovation; China Customer Relations' Taiying Group Ltd.; Newater's Crouching Tiger Holding Limited). The record read "Parent".
 */
function definedBuyer(acqIn: string, flat: string): string {
  const owned = new RegExp(String.raw`${escapeRx(acqIn)}(?:\s*\([^()]{0,40}\))?,?\s+an?\s+(?:(?:direct|indirect|newly[- ]formed|wholly[- ]owned)\s+){0,3}subsidiary\s+of\s+([A-Z][\w&.'’-]*(?:\s+[A-Z][\w&.'’-]*){0,4})`).exec(flat)?.[1];
  // (Up to the next sentence, which may run straight on: "of XOMA Royalty In accordance with Rule 2.10(b)".)
  const owner = owned ? cleanPartyName(owned.replace(/\s+(?:In|On|At|The|For|As|By|Under)$/, "")) : "";
  const acq = owner && isPlausibleName(owner) ? owner : acqIn;
  const term = /^(?:the\s+)?(Parent|Purchaser|Buyer|Acquir[eo]r)$/i.exec(acq.trim())?.[1];
  if (!term) return acq;
  // (Also a second term: "Fury Resources, Inc. ("Buyer" or "Parent")", Battalion.)
  const m = new RegExp(String.raw`\b(?:with|and|by|among)\s+([A-Z][\w&.,'’\- ]{2,80}?)(?:,\s+an?\s+[^()"“]{0,180}?)?\s*\(\s*(?:the\s+)?(?:["“][^"”]{1,30}["”]\s+or\s+(?:the\s+)?)?["“]\s*${term}\s*,?\s*["”]\s*\)`).exec(flat);
  const name = m ? cleanPartyName(m[1]) : "";
  return name && isPlausibleName(name) && !/^(?:the\s+)?(?:Parent|Purchaser|Buyer|Company|Merger Sub)\b/i.test(name) ? name : acq;
}

/**
 * A company's brand in lower case in a headline, which the name patterns can't start: "argenx to Acquire Forte Biosciences,
 * Inc.", "onsemi to Acquire …", "Carlyle to acquire bluebird bio". Only a word the release also writes as a name, with its legal
 * form, a listing or a possessive ("argenx SE", "argenx (Euronext & Nasdaq: ARGX)", "argenx's"), so "certain" and "assets" stay words.
 */
function lowerCaseBrand(headline: string, flat: string): string | null {
  const word = /^([a-z][a-z0-9-]{3,}(?:\sbio)?)(?=\s+(?:to|will|agrees?|has|have|signs?|enters?|announces?|acquires?|completes?|closes?)\b)/.exec(headline)?.[1] ?? /\b(?:[Aa]cquire|[Aa]cquires|[Aa]cquired\s+by|[Aa]cquisition\s+of)\s+([a-z][a-z0-9-]{3,}(?:\sbio)?)(?=[\s,]|$)/.exec(headline)?.[1];
  if (!word) return null;
  const shown = new RegExp(String.raw`(?<![A-Za-z0-9])${escapeRx(word)}(?:,?\s(?:B\.?V\.?|N\.?V\.?|SE|AG|S\.A\.?|plc|Inc\.?|Ltd\.?|LLC|Corp(?:oration)?\.?|Limited|GmbH)(?=[\s,(]|$)|\s*\([^()]{0,40}:\s?[A-Z]{1,6}\)|['’]s\s)`).test(flat);
  return shown ? word : null;
}

export function parsePressRelease(textIn: string, ctx: PressContext): ParsedPress | null {
  // A place before the name: "acquire Miami, Florida-based Sudsies, Inc.". A name with a comma of its own stays whole for the
  // patterns, which end a name at a comma ("Covetrus to Be Acquired by Clayton, Dubilier & Rice and TPG" read "Clayton"); the
  // comma goes back on at the end.
  const text = textIn.replace(PLACE_BEFORE_NAME, "$1 ").replace(CD_AND_R_COMMA, "Clayton Dubilier & Rice");
  // A call transcript filed as an exhibit reads like a release, and its title runs into the target's name (Kaleyra's "mGage Conference Call").
  if (/\b(?:C\s?O\s?R\s?P\s?O\s?R\s?A\s?T\s?E|C\s?O\s?N\s?F\s?E\s?R\s?E\s?N\s?C\s?E\s+C\s?A\s?L\s?L)\s+P\s?A\s?R\s?T\s?I\s?C\s?I\s?P\s?A\s?N\s?T\s?S\b|\bOperator\s+(?:Good|Greetings|Welcome|Ladies|Thank)/.test(flatten(text).slice(0, 3000))) return null;
  // An expert's report or consent filed as an exhibit is no release: "At your request, Ryder Scott Company, L.P. … has prepared an estimate of
  // the proved reserves … to be acquired by Crescent Energy Company" made the engineers a target.
  if (/\bAt your request\b|\bhas prepared an estimate of the (?:proved )?reserves\b|\bconsent of independent (?:petroleum engineers|registered public accounting firm)\b|\bTBPELS\b/i.test(flatten(text).slice(0, 1500))) return null;
  const { headline, body } = splitHeadline(text);
  const filerDisplay = displayName(ctx.filerName);
  // "Bernhard will acquire the Company" -> name the filer explicitly so the patterns can see it.
  const intro = body.slice(0, 3000).replace(/\bthe Company\b(?!['’]s)/g, filerDisplay);
  // Terms can sit in headline bullets as well as the body.
  const terms = termsSection(flatten(text));

  const hl = headline.toLowerCase();
  const dealWords = /\b(acquir|acquisition|merger|merge|combin|go private|take (?:the )?company private|going private|to be acquired|sale to)\w*/i;
  if (!dealWords.test(headline) && !/definitive (?:merger |arrangement )?agreement|agreement and plan of merger|merger agreement|arrangement agreement/i.test(intro)) return null;
  // Unsolicited proposals and non-binding bids aren't signed deals.
  // ("AG Mortgage Investment Trust Submits Offer to Acquire Western Asset Mortgage Capital": a proposal to the board.)
  if (/\b(?:propos(?:es|ed|al)|non-binding|unsolicited|indication of interest|letter of intent|letter to (?:the )?board|rejects?|bid for|submits? (?:[\w-]+\s+){0,3}(?:offer|bid)|(?:raises|increases|reaffirms)\s+(?:its\s+)?offer)\b/i.test(headline) && !/definitive (?:merger )?agreement|agreement and plan of merger/i.test(headline + " " + intro.slice(0, 600))) {
    return null;
  }
  // A letter of intent, binding or not, is no signed deal: "Predictive Oncology Announces Agreement to be Acquired by Renovaro … has entered
  // into a binding letter of intent with Renovaro" (it ended in 2025 without a merger agreement).
  // (Not a completion that recalls the letter: "has completed its acquisition of … Neumann. On October 15, 2014 the Company announced it had signed a Letter of Intent".)
  const doneNow = /\b(?:has|have)\s+(?:completed|closed|acquired)\b/i.test(intro.slice(0, 800)) || /\b(?:Completes?|Closes|Acquires|Has Acquired)\b/i.test(headline);
  if (!doneNow && /\b(?:entered\s+into|signed|executed)\s+(?:a\s+|an\s+)?(?:binding\s+|non-binding\s+)?letter\s+of\s+intent\b/i.test(intro.slice(0, 800)) && !/definitive (?:merger |purchase |arrangement )?agreement|agreement and plan of merger|merger agreement/i.test(headline + " " + intro.slice(0, 800))) return null;
  // Financing / capital markets releases that happen to mention "premium" — unless the body clearly
  // describes an acquisition (deal sub-headlines often say "accretive to earnings").
  const dealIntro = /definitive (?:merger |arrangement )?agreement|agreement and plan of merger|(?:will|to) acquire\b|to be acquired/i.test(intro.slice(0, 1500));
  if (/\b(?:notes?|offering|debentures|credit facility|dividend|earnings|results|guidance|tender offer for .*notes)\b/i.test(headline) && !dealWords.test(headline) && !dealIntro) return null;

  let kind: PressKind = "announcement";
  // "Early termination of the HSR waiting period" is an antitrust clearance, the opposite of a deal ending.
  if (/\bterminat/.test(hl.slice(0, 160)) && !/\b(?:early\s+)?terminat\w*\s+of\s+(?:the\s+)?(?:applicable\s+)?(?:Hart-Scott-Rodino|HSR|waiting period)|waiting period[^.]{0,40}terminat/.test(hl.slice(0, 200)))
    kind = "termination";
  // Completion only when the headline's main verb says so ("X Completes Acquisition of Y"),
  // not when a sub-clause mentions closing or completion.
  else if (
    /^.{0,90}?\b(?:completes?|completed|closes|closed|finalizes|finalized)\b\s+(?:its\s+|the\s+)?(?:previously announced\s+)?(?:\$[\d.,]+\s*(?:billion|million)\s+)?(?:acquisition|merger|sale|combination|business combination|tender offer|transaction|take[- ]private)/i.test(
      headline,
    ) ||
    /^(?:completion|closing) of (?:the )?(?:acquisition|merger)/i.test(headline) ||
    // ("Actavis Completes Forest Laboratories Acquisition".)
    /^.{0,40}?\bCompletes?\s+[A-Z][\w&.'’ -]{2,50}\s+(?:Acquisition|Merger)\b/.test(headline) ||
    // "Acme Acquires Widget" / "Acme Has Acquired Widget": signed and closed at once (typical for private targets).
    (/^.{0,90}?\b(?:acquires|has acquired)\b/i.test(headline) && !/\b(?:signed|entered\s+into)\s+(?:a\s+|an\s+)?(?:definitive\s+)?(?:merger\s+|purchase\s+)?agreement\s+to\s+acquire\b/i.test(intro.slice(0, 900))) || (/^.{0,90}?\b(?:acquires|has acquired)\b/i.test(headline) && /\bsigned and closed\b|\btransaction closed\b|\bclosed (?:yesterday|today)\b/i.test(intro.slice(0, 900))) ||
    (new RegExp(String.raw`^.{0,90}?\bannounces (?:the |its )?${DEAL_ADJ}acquisition of\b`, "i").test(headline) && /\b(?:has|have) (?:completed|closed|acquired)\b|\b(?:completed|closed) (?:its|the) acquisition\b/i.test(intro.slice(0, 900)))
  ) {
    kind = "completion";
  }
  else if (
    // Unless the headline announces the deal itself (Western Digital's SanDisk release mentions an earlier investment).
    (/previously announced|previously disclosed/i.test(intro.slice(0, 600)) && !(ANNOUNCES_DEAL.test(headline) && !/\b(?:amend|revis|increas|rais|extend)/i.test(headline))) ||
    // ("Encourages Stockholders to VOTE FOR the AMENDED Merger": Pelican's, with Nuclear Engineering Holdings' own deal;
    // "ISS Recommends … Vote "FOR" the Pending Merger with restor3d".)
    // ("TINGO and MICT Announce Filing of Form S-4 Merger Registration": never the deal's first document, and it read backwards.)
    /\b(?:(?:stockholders?|shareholders?|regulators?|court|members) (?:approve|approval)|receives? (?:\w+ )?approval|go-shop|expiration|expires|record date|exchange ratio|special meeting|clearance|\bhsr\b|extends?|update|adjourn|early termination of waiting|vote\s+["“]?for\b|filing of (?:(?:a|its|the) )?(?:form )?(?:s-4|f-4|registration statement))/i.test(hl)
  ) {
    kind = "update";
  }

  const mentions = tickerMentions(body.slice(0, 5000));

  const brand = lowerCaseBrand(headline, flatten(text).slice(0, 8000));
  const capital = brand?.replace(/(^|\s)([a-z])/g, (_, gap: string, letter: string) => gap + letter.toUpperCase());
  let parties = matchParties(brand ? headline.replace(brand, capital!) : headline, HEADLINE_PATTERNS);
  if (parties && brand) parties = { acq: parties.acq.replace(capital!, brand), tgt: parties.tgt.replace(capital!, brand) };
  // A founder and his company merging with the filer: "David Bailey and Bitcoin-Native Holding Company Nakamoto Announce
  // Merger with KindlyMD", where KindlyMD "entered into a definitive merger agreement with Nakamoto Holdings Inc.". A person
  // named first, and the text saying so: two buyers merging with the filer are another deal.
  if (!parties) {
    const founder = FOUNDER_MERGER.exec(headline);
    const squashed = (s: string) => normalizeName(s).replace(/\s+/g, "");
    if (founder && !/\b(?:Capital|Partners|Group|Holdings|Bank|Sachs)$/.test(founder[1]) && squashed(cleanPartyName(founder[3])) === squashed(filerDisplay)) {
      const tgt = cleanPartyName(founder[2]);
      if (isPlausibleName(tgt) && new RegExp(String.raw`\bdefinitive\s+merger\s+agreement\s+with\s+${escapeRx(tgt)}\b`).test(flatten(text).slice(0, 3000))) parties = { acq: filerDisplay, tgt };
    }
  }
  if (!parties) {
    // (Not two buyers raising their price: "Trian and General Catalyst Agree to Increase Merger Consideration to $52.00 per Share in Cash for Janus Henderson Group plc".)
    const sym = /\s(?:agree|agrees)\s+to\s+(?:increase|raise|amend|extend)\b/i.test(headline) ? null : SYMMETRIC_HEADLINE.exec(headline);
    if (sym && /\bblank[- ]check\b|\bspecial purpose acquisition\b|\btrust account\b|\bheld in trust\b|\bcash in trust\b/i.test(flatten(text).slice(0, 6000))) return null;
    if (sym) {
      const a = cleanPartyName(sym[1]);
      const b = cleanPartyName(sym[2]);
      if (isPlausibleName(a) && isPlausibleName(b) && !sameCompany(a, b)) parties = resolveSymmetric(a, b, intro);
    }
  }
  const bodyParties = matchParties(intro, BODY_PATTERNS);
  if (!parties) parties = bodyParties;
  // Headline "go private" / "announces agreement" with the issuer as target.
  if (!parties && /go(?:ing)? private|take (?:the )?company private|to be acquired/i.test(headline) && bodyParties) parties = bodyParties;
  // The buyer filed this 8-K: "RBC bearings Incorporated Acquires …", "The Arena Group d/b/a Paradium.AI Acquires …"
  // have buyer names the patterns can't read, so take the filer as the buyer when it's named in the headline.
  if (!parties) {
    const buy = FILER_BUYER_HEADLINE.exec(headline);
    const filerWord = filerDisplay.split(/[\s,.]+/).find((w) => w.length >= 3)?.toLowerCase();
    const namesFiler = buy && ((filerWord && buy[1].toLowerCase().includes(filerWord)) || ctx.filerTickers.some((t) => new RegExp(`\\b${t}\\b`).test(buy[1])));
    if (buy && namesFiler) {
      const tgt = cleanPartyName(buy[2]);
      if (isPlausibleName(tgt) && !sameCompany(tgt, filerDisplay)) parties = { acq: filerDisplay, tgt };
    }
  }
  if (!parties) return null;
  // A programme sold, not a company: "Prothena and Novo Nordisk Announce Acquisition Agreement for Prothena's ATTR Amyloidosis Programme".
  if (/\bAcquisition Agreement for\b.*['’]s\b.*\bProgram(?:me)?s?\b/i.test(headline)) return null;
  // Who becomes whose subsidiary decides the roles a headline leaves open: "Ra Medical Systems Enters Into Definitive Merger
  // Agreement with Catheter Precision", where "Catheter Precision will become a wholly owned subsidiary of Ra Medical".
  const subsidiary = BECOMES_SUBSIDIARY.exec(intro);
  if (subsidiary && sameCompany(cleanPartyName(subsidiary[1]), parties.acq) && sameCompany(cleanPartyName(subsidiary[2]), parties.tgt)) parties = { acq: parties.tgt, tgt: parties.acq };
  const agreedToBe = AGREED_TO_BE_ACQUIRED.exec(intro);
  if (agreedToBe && sameCompany(cleanPartyName(agreedToBe[1]), parties.acq) && sameCompany(cleanPartyName(agreedToBe[2]), parties.tgt)) parties = { acq: parties.tgt, tgt: parties.acq };
  // A headline's next sentence run on to the name: "VSE CORPORATION ANNOUNCES ACQUISITION OF KELLSTROM AEROSPACE PROVIDES
  // PRELIMINARY THIRD QUARTER 2024 RESULTS". (A verb only with more words after it: "Consumer Reports" is a name.)
  parties.tgt = parties.tgt.replace(/\s+(?:PROVIDES|REPORTS|Provides|Reports)\s+\S.*$/, "");
  // …or a sub-headline in capitals: "MATERION CORPORATION TO ACQUIRE OPTICS BALZERS" / "COMBINATION CREATES A GLOBAL LEADER IN …".
  parties.tgt = parties.tgt.replace(/\s+(?:COMBINATION|TRANSACTION|ACQUISITION|MERGER|DEAL)\s+(?:CREATES|WILL|EXPANDS|ADDS|STRENGTHENS|ACCELERATES|BRINGS|ENHANCES|POSITIONS|DELIVERS|FORMS)\b.*$/, "");
  // …or the dateline's place: "Mercury Systems Completes Acquisition of American Panel Corporation ANDOVER, Mass." / "- Sept. 23, 2019".
  parties.tgt = parties.tgt.replace(/(\b(?:Corporation|Corp\.?|Inc\.?|Company|LLC|Ltd\.?))\s+(?!(?:LLC|LLP|LTD|INC|PLC|USA|LP|SCA|SAS|SPA|SARL|GMBH|AG|SA|NV|BV)\b)[A-Z]{3,}(?:\s+[A-Z]{3,})*$/, "$1");
  parties.tgt = parties.tgt.replace(/\s+[A-Z]{3,}(?:\s+[A-Z]{3,})*,\s+(?:Mass|Calif|Fla|Va|Ga|Pa|Tex|Ill|Mich|Wash|Colo|Conn|Md|Minn|Mo|Wis|Ariz|Ore|Tenn|Ky|Ala|La|Okla|Kan|Neb|Nev|N\.J|N\.Y|N\.C|S\.C|N\.H|Del|Ind|Utah|Ohio|Texas)\.?$/, "");
  // A slide deck's title around the names (some deals are read only from their deck: Jazz / GW, Armstrong / Zahner): "Investor Presentation
  // VNCE Acquires OVO AUGUST 2026", "November 2020 Griffin Capital Essential Asset REIT to Acquire CCIT II", "Coeur Mining Creates Coeur Capital
  // and Announces Definitive Agreement to Acquire Global Royalty Corporation".
  const MONTH_YEAR = String.raw`(?:January|February|March|April|May|June|July|August|September|October|November|December)\s+(?:19|20)\d{2}`;
  parties.acq = parties.acq
    .replace(/^(?:Investors?|Analyst|Investor and Analyst)\s+(?:Presentation|Update)\s+/i, "")
    .replace(new RegExp(String.raw`^${MONTH_YEAR}\s+`, "i"), "")
    .replace(/\s+(?:Creates|CREATES)\s+\S.*$/, "");
  // ("UCB to Acquire Zogenix Capital Markets Conference Call 19 January 2022". A trailing month and year the ingest's name cleaning takes off,
  // after the carve-out checks: cut here, "IRISYS" met the deck's "IRISYS's business" and Recro's purchase, read only from its deck, was lost.)
  parties.tgt = parties.tgt.replace(/\s+(?:Capital Markets\s+)?(?:Conference|Investor|Analyst)\s+Call\b.*$/i, "");
  // A headline naming no company ("AMERICAN CAPITAL AGENCY CORP. TO ACQUIRE ITS EXTERNAL MANAGER"): the body names it.
  // (Or after a comma: "iRobot Acquires Its Largest European Distributor, Robopolis SAS".)
  if (/^(?:its|their|our)\s/i.test(parties.tgt)) {
    const named = /,\s+([A-Z][^,]{1,80})$/.exec(parties.tgt)?.[1] ?? new RegExp(`${escapeRx(parties.tgt)},\\s+([A-Z][\\w&.' -]{1,60}?)(?=\\s+[A-Z][a-z]+\\s+[a-z]|\\s*$)`).exec(headline)?.[1];
    if (named && isPlausibleName(named)) parties = { ...parties, tgt: named };
    else if (bodyParties && !/^(?:its|their|our)\s/i.test(bodyParties.tgt)) parties = { ...bodyParties };
    // (Else the description stays for the name-from-the-text step below: "La Rosa Holdings Acquires Its Twelfth Real Estate Brokerage
    // Franchisee" is BF Prime LLC.)
  }
  // A stake alone is no takeover: "CONSTELLATION COMPLETES ACQUISITION OF OWNERSHIP STAKE IN TEXAS NUCLEAR PLANT", "Vespoint Acquires Controlling
  // Interest In Midwest Holding". (A stake with more words goes on: "Controlling Stake and Assume Sponsorship of TerraForm Power".)
  if (/^(?:an?\s+)?(?:[\d.]+\s*(?:%|percent)\s+)?(?:ownership|minority|majority|equity|controlling|non-controlling)\s+(?:stake|interest)$/i.test(parties.tgt.trim())) return null;
  // …or joined by "and": "E2open to Acquire BluJay Solutions and Raises $1.1 Billion …" (the target read "BluJay Solutions and Raises").
  // …or a verb with no "and": "Chicken Soup for the Soul Entertainment Announces Acquisition of Truli.com Brings Total Hours of Programming …".
  parties.tgt = parties.tgt.replace(/\s+(?:Brings|Adds|Expands|Strengthens|Bolsters|Broadens|Accelerates|Enhances|Extends)\s+(?:Total|Its|the|Our|New|More|\d)[\s\S]*$/, "");
  parties.tgt = parties.tgt.replace(/\s+(?:and|AND|&)\s+(?:Raises|Reports|Provides|Announces|Updates|Reaffirms|Increases|Secures|Prices|Declares|Issues|Expands|Launches|Surpasses|Exceeds|Achieves|Reaches|Delivers|Strengthens|RAISES|REPORTS|PROVIDES|ANNOUNCES|UPDATES|REAFFIRMS)(?:\s.*)?$/, "");
  // A name cut at an abbreviation's period: "Kadant to Acquire German Blade Manufacturer Joh. Clouth" read "Joh".
  if (/^[A-Z][a-z]{1,3}$/.test(parties.tgt)) {
    const cut = new RegExp(`\\b${escapeRx(parties.tgt)}\\.\\s+([A-Z][a-z][\\w-]*)`).exec(headline);
    if (cut) parties.tgt = `${parties.tgt}. ${cut[1]}`;
  }
  // A list of past purchases in a release about something else: "Over the last several years, PGTI has acquired Western Window
  // Systems, NewSouth Window Solutions, Eco Window Systems, Anlin Windows & Doors, and Martin Door." (executive promotions).
  if (!headline.includes(parties.tgt.split(/\s+/)[0])) {
    const flatAll = flatten(text);
    const at = flatAll.indexOf(parties.tgt);
    if (at >= 0) {
      const sentence = flatAll.slice(flatAll.lastIndexOf(". ", at) + 2, at + parties.tgt.length + 250);
      // (Right after "acquired": "FICO Acquires Adeptra, Adding Real-Time, Mobile Customer Engagement and …" is a headline, not a list.)
      const list = new RegExp(`\\bacquired\\s+${escapeRx(parties.tgt)},\\s+[A-Z][^,.;]{1,50},\\s+[A-Z][^,.;]{1,50},?\\s+and\\s+[A-Z]`);
      if (/^(?:(?:Over|In|During)\s+the\s+(?:last|past)\b|Since\s+(?:its\s+)?\d{4}|In recent years)/i.test(sentence) || list.test(sentence)) return null;
    }
  }

  // Prefer the fuller body names when they clearly extend the same name (e.g. "ACV" -> "ACV Auctions Inc."),
  // but never adopt run-on captures that cross a sentence ("CD&R. About Sealed Air ...").
  const extends_ = (longer: string, shorter: string) =>
    longer.length > shorter.length && longer.length <= 70 && longer.toLowerCase().startsWith(shorter.toLowerCase()) && !/\.\s+[A-Z]/.test(longer.slice(shorter.length));
  if (bodyParties) {
    if (extends_(bodyParties.acq, parties.acq)) parties.acq = bodyParties.acq;
    if (extends_(bodyParties.tgt, parties.tgt)) parties.tgt = bodyParties.tgt;
  }
  parties.tgt = withApostrophe(parties.tgt, headline).replace(/^(?:Spain|Germany|France|Italy|Israel|Japan|China|India|Brazil|Canada|Mexico|Australia|Europe|Asia|Africa|Korea|Sweden|Norway|Denmark|Finland|Netherlands|Switzerland|Austria|Poland|Ireland|Portugal|Belgium|Turkey|Britain|U\.K\.|UK)['’]s\s+(?=[A-Z])/, "");
  // A headline cut after a description ("… Acquisition of Mobile Game Creator" / "Playdemic from AT&T"): the name
  // follows it in the text, and the description goes (cleanPartyName).
  // Only a mixed-case word that runs on into lower case ("Playdemic from AT&T"): what follows a cut headline is
  // usually the dateline ("CLEVELAND, Ohio", "London, UK") or the first sentence ("The …", "Energy Steel & Supply").
  // A description with the name at its end: "Disruptive Energy Drink Business GHOST" → "GHOST".
  // (Case-sensitive, so the name must be capitalised; the role word in Title Case or capitals.)
  const roles = "Business|Company|Provider|Platform|Firm|Developer|Leader|Pioneer|Maker|Manufacturer|Distributor|Producer|Specialist|Vendor|Innovator|Supplier|Agency";
  const tail = new RegExp(`^(.+\\s(?:${roles}|${roles.toUpperCase()}))\\s+([A-Z][\\w.&'’-]*(?:\\s+[A-Z][\\w.&'’-]*){0,2})$`).exec(parties.tgt);
  if (tail && isDescriptionOnly(tail[1]) && isPlausibleName(tail[2]) && !isDescriptionOnly(tail[2]) && !/^(?:of|in|for|and|the|to|with|from)\b/i.test(tail[2])) parties.tgt = tail[2];
  const runOn = () => new RegExp(`${escapeRx(parties!.tgt)}\\s+([A-Z](?=[\\w.&'’-]*[a-z])[\\w.&'’-]{2,})(?=\\s+[a-z])`).exec(flatten(text).slice(0, 5000));
  const runOnOk = (m: RegExpExecArray | null): m is RegExpExecArray => !!m && isPlausibleName(m[1]) && !/^(?:The|This|That|These|Today|Its|Our)$/.test(m[1]) && !sameCompany(m[1], parties!.acq);
  // (A listed company whose name is all ordinary words, "The New Home Company (NYSE: NWHM)", is a name.)
  const listedName = new RegExp(`${escapeRx(parties.tgt)}[^()]{0,40}\\((?:NYSE|NASDAQ|Nasdaq|NYSE American|Cboe)\\b`).test(flatten(text).slice(0, 8000));
  if (isDescriptionOnly(parties.tgt) && !listedName) {
    // No name at all: the headline gives it after the description ("… B2B Intelligence Leader, Clearbit", "… Edge AI
    // Pioneer Kinara to Redefine …"), as a name the release repeats (not "Combining …", "From Kvaerner", "In China").
    const flat = flatten(text);
    const m = new RegExp(`${escapeRx(parties.tgt)}(?:,\\s+|\\s+)([A-Z][\\w.&'’-]*(?:\\s+[A-Z][\\w.&'’-]*){0,3})(?=$|,|\\s+[a-z]|\\s+(?:To|For|In|With)\\b)`).exec(headline);
    const cand = m ? cleanPartyName(m[1].replace(/\s+(?:To|For|In|With)$/, "")) : null;
    const notWord = (c: string) => !/^(?:in|from|to|for|with|by|on|at|of|and|or|into|adjacent|including|plus|enters?|raises?|secures?|projected|expands?|adds?|creates?|strengthens?|bringing|combining|board|earnings|private|regulatory|assets?|locations?|business|portfolio|facilities|agency|center|greenhouse)\b|ing\b/i.test(c.split(/\s+/)[0]);
    const repeated = (c: string) => (flat.match(new RegExp(`\\b${escapeRx(c)}\\b`, "g")) ?? []).length >= 3;
    const usable = (c: string | null | undefined): c is string => !!c && isPlausibleName(c) && !isDescriptionOnly(c) && notWord(c) && repeated(c) && !sameCompany(c, parties!.acq);
    if (usable(cand)) parties.tgt = cand;
    // Or only the text does: "FRANKLIN ELECTRIC ACQUIRES WATER TREATMENT COMPANY … has acquired Puronics, Inc.".
    else if (usable(bodyParties?.tgt)) parties.tgt = bodyParties!.tgt;
  } else if (/\s(?:Leader|Provider|Maker|Developer|Specialist|Producer|Creator|Manufacturer|Supplier|Distributor|Integrator)$/.test(parties.tgt)) {
    // The name after a comma: "Ovintiv Announces Agreement to Acquire Montney Oil Producer, Logan Energy Corp.".
    const afterComma = new RegExp(`${escapeRx(parties.tgt)},\\s+([A-Z][\\w.&'’-]*(?:\\s+[A-Z][\\w.&'’-]*){0,3})(?=$|,|\\s+[a-z])`).exec(headline);
    const named = runOn();
    // (Not a verb: "Exactech Acquires Key Supplier, Secures Proprietary …".)
    const verb = /^(?:Secures?|Expands?|Adds?|Strengthens?|Extends?|Enhances?|Creates?|Bolsters?|Broadens?|Accelerates?|Advances?|Enters?|Completes?|Acquires?|Announces?|Further\w*|\w+ing)\b/;
    if (afterComma && !verb.test(afterComma[1]) && isPlausibleName(cleanPartyName(afterComma[1])) && !sameCompany(afterComma[1], parties.acq)) parties.tgt = cleanPartyName(afterComma[1]);
    else if (runOnOk(named)) parties.tgt = cleanPartyName(`${parties.tgt} ${named[1]}`);
  }

  // The headline gives a term the release defines for a company with a legal form: "Prosperity Bancshares to Acquire Lone Star and Lone
  // Star Bank" over "Lone Star State Bancshares, Inc. ("Lone Star")". The company's full name then, which its later reports use.
  {
    const head = flatten(text).slice(0, 6000);
    const defined = new RegExp(`([A-Z][\\w&.'’-]*(?:\\s+(?:[A-Z][\\w&.'’-]*|of|and|&))*,?\\s+(?:Inc|LLC|L\\.L\\.C|Ltd|Limited|Corp|Corporation|Company|Co|GmbH|AG|S\\.A|N\\.V|B\\.V|plc|LP|L\\.P|Holdings)\\.?)\\s*\\(\\s*(?:the\\s+)?["“]([^"”]{2,40})["”]`, "g");
    for (const m of head.matchAll(defined)) {
      const [full, term] = [cleanPartyName(m[1]), m[2].trim()];
      // (Only "<term> and …": the term alone is expanded later, after the carve-out checks have read it: Sunnova / "Lennar's" SunStreet.)
      const named = parties.tgt.startsWith(`${term} and `) || parties.tgt.startsWith(`${term} & `);
      if (named && full !== term && full.startsWith(term.split(" ")[0]) && isPlausibleName(full) && !sameCompany(full, parties.acq)) {
        parties.tgt = full;
        break;
      }
    }
  }
  // "Thoma Bravo PROS Shareholders" -> "Thoma Bravo": cut the acquirer where the target's name starts.
  const tgtFirst = parties.tgt.replace(/^The\s+/, "").split(/[\s,]+/)[0];
  if (tgtFirst.length >= 3) {
    const at = parties.acq.indexOf(` ${tgtFirst}`);
    // ("Galenica and Relypsa Announce Agreement for Galenica to Acquire Relypsa" cuts to "Galenica and".)
    if (at > 0) parties.acq = parties.acq.slice(0, at).replace(/\s+(?:and|&|or|of|for|with|the)$/i, "");
  }
  parties.acq = parties.acq.replace(/\s+(?:Shareholders|Stockholders)$/, "");
  // A going-private release may name the buyer only by the term it defines: "… Merger Agreement") with Taiying Group Ltd. ("Parent") …, Parent will acquire the Company".
  parties.acq = definedBuyer(parties.acq, flatten(text).slice(0, 5000));

  const acquirer = withTicker(parties.acq, mentions, parties.tgt);
  let target = withTicker(parties.tgt, mentions, parties.acq);
  // Two targets in one headline ("Royal Gold to Acquire Sandstorm Gold and Horizon Copper"): the one the release lists on
  // a US exchange ("Sandstorm Gold Ltd. (TSX: SSL; NYSE: SAND)"); Horizon trades over the counter.
  // The listed company's name must start with the part: "Golar LNG Partners" is not Golar LNG Limited, and "AIG Star"
  // (a carve-out of AIG's Japanese life insurers) is not AIG.
  if (!target.ticker && /\s(?:and|&)\s/.test(target.name)) {
    for (const part of target.name.split(/\s+(?:and|&)\s+/)) {
      const p = normalizeName(part);
      if (p.length < 4) continue;
      const m = mentions.find((x) => x.ticker && x.exchange && /^(?:NYSE|NASDAQ|NYSE American|Cboe)$/.test(x.exchange) && (normalizeName(x.name) === p || normalizeName(x.name).startsWith(`${p} `)));
      if (m) {
        target = { name: m.name, ticker: m.ticker, exchange: m.exchange };
        break;
      }
    }
  }
  // Buying a division or assets of a named company is not buying that company. A headline that breaks at the possessive
  // is checked by its own name too: the listing turns "Stanley Black & Decker's" into "Stanley Black & Decker, Inc.",
  // which the headline never writes. Only that check: the headline's name stops at any possessive ("O'Charley" of
  // "O'Charley's for $9.85"), and the other checks would read the lower-case word after it as a unit.
  if (/^rights$/i.test(target.name)) return null;
  // (A headline's footnote digit doesn't hide one: "… Eurofins Scientific's Electrical & Electronics Business 1".)
  const bareHeadline = headline.replace(/\s+\d$/, "");
  if (isCarveOut(bareHeadline, intro, target.name) || (parties.tgt !== target.name && breaksAtPossessive(bareHeadline, intro, parties.tgt))) return null;
  // A unit's long name before its business word: "Spirent Communications plc's High-Speed Ethernet and Network Security Testing Business",
  // and its closing release's list, with the hyphen spaced out: "… plc's High - Speed Ethernet, Network Security and Channel Emulation Testing Business".
  // By the headline's own name too: the listing gives "Black Knight, Inc.", the headline "Black Knight's Optimal Blue Business"
  // (ICE and Black Knight selling it), "Boral Limited" and "Boral's North American Building Products Businesses" (Westlake).
  // The words between the name and its possessive continue the name: "Wright Medical To Join Stryker's Trauma And Extremities
  // Business" is the buyer's segment, and the deal is the whole of Wright Medical.
  for (const n of new Set([target.name, parties.tgt]))
    if (new RegExp(String.raw`${escapeRx(n)}(?:\s+(?!(?:To|Will|Joins?|Joining|And|With|Into|Of|In|For|As|At|From|Under|Within|Expands?|Expanding|Strengthens?|Strengthening|Adds?|Adding|Becomes?|Creates?|Creating|Bolsters?|Enhances?|Broadens?|Accelerates?)\b)[A-Z][\w&.-]*){0,3}(?:\s+(?:plc|PLC|Inc\.?|SE|AG|N\.V\.|Ltd\.?))?['’]s\s+(?:(?:[A-Z][\w&-]*|-),?\s+(?:and\s+|&\s+)?){1,12}(?:Business(?:es)?|Division|Unit|Segment)\b`).test(bareHeadline)) return null;
  // The full name of a one-word target the release defines: "Citizens National Corporation ("Citizens") (OTCPK: CZNL)", which
  // otherwise matched the insurer Citizens, Inc. Only a name that starts with the short form, and after the carve-out checks, which
  // read the text's own short form ("Lennar's residential solar platform").
  if (!target.ticker && /^[A-Z][a-z]{2,}$/.test(target.name)) {
    const defined = new RegExp(String.raw`\b(${escapeRx(target.name)}\s[A-Z][\w&.'’ -]{1,50}?(?:,\s(?:Inc|Corp|Ltd|LLC|L\.P)\.?)?)\s*\(\s*(?:the\s+)?["“]\s*${escapeRx(target.name)}\s*["”]`).exec(flatten(text).slice(0, 8000));
    // (Not the bank under it: "United Community Bancorp, the parent company of United Community Bank ("United" or "UCB")".)
    const before = defined ? flatten(text).slice(0, 8000).slice(Math.max(0, defined.index - 60), defined.index) : "";
    if (defined && isPlausibleName(defined[1]) && !/\b(?:parent(?:\s+company)?|holding\s+company)\s+(?:of|for)\s+$/i.test(before)) target = { ...target, name: defined[1].replace(/\s+\.\s*$/, "").replace(/\.\s+(Inc|Corp|Ltd)\b/, ", $1") };
  }

  const issuerRole: "acquirer" | "target" | null =
    sameCompany(ctx.filerName, target.name) || (target.ticker && ctx.filerTickers.includes(target.ticker))
      ? "target"
      : sameCompany(ctx.filerName, acquirer.name) || (acquirer.ticker && ctx.filerTickers.includes(acquirer.ticker))
        ? "acquirer"
        : null;

  const value = extractValue(terms);
  // (A ticker both sides read as is the buyer's: PAETEC / XETA's release lists only PAET.)
  const advisors = extractAdvisors(flatten(text), acquirer.name, target.name, issuerRole, target.ticker === acquirer.ticker ? null : target.ticker, acquirer.ticker);
  // The release's own date: its dateline (Cardinal's release of October 13, 2026 for Hughes Brothers came with an 8-K
  // on October 19), or for a completion, the announcement it refers back to ("the definitive share sale and purchase
  // agreement … announced on December 9, 2025": Cronos / CanAdelaar). The ingest decides how far back it may reach.
  // The release's own dateline, in any of its forms.
  const dateline = isoDateIn(RELEASE_DATELINE.exec(text)?.[0]) ?? datelinesOf(text)[0];
  // A purchase signed and closed at once is announced by its closing release ("Rumble Acquires … Callin", "LONGBOAT KEY, Fla.; May 15,
  // 2023"; Live Ventures / Flooring Liquidators, dated five days before its 8-K): its dateline then, unless it says it was announced before.
  const announcedOn =
    kind === "announcement"
      ? dateline
      : kind === "completion"
        ? (isoDateIn(ANNOUNCED_ON.exec(flatten(text).slice(0, 4000))?.[0]) ?? signedOnBefore(flatten(text).slice(0, 4000)) ?? (saysAnnouncedEarlier(text) ? undefined : dateline))
        : undefined;
  // (Taken from the dateline: the ingest then holds it to 10 days before the filing, as for an announcement. Vishay's Newport Wafer Fab
  // release of March 2024 says "March 6, 2023".)
  const datedByLine = kind === "completion" && !!announcedOn && announcedOn === dateline && !ANNOUNCED_ON.test(flatten(text).slice(0, 4000));

  // A target the release lists abroad only: "Logan Energy Corp. ("Logan") (TSXV: LGN)" (Ovintiv). Not one listed in the US
  // too ("(TSX: ABC, NYSE: ABC)").
  // (Any case of its name and suffix, and a few more capitalised words: "exactEarth Ltd. (TSX: XCT)", "DS Smith Plc (LSE:
  // SMDS", "HighGold Mining Inc. (TSX-V: HIGH". Not a seller named after it, in ordinary words: Main Event, "… of Ardent
  // Leisure Group (ASX: ALG)".)
  const tgtCore = escapeRx(target.name.replace(/,?\s+(?:Inc|Corp|Ltd|LLC|Limited|Corporation|plc)\.?$/i, "")).replace(/[A-Za-z]/g, (c) => `[${c.toLowerCase()}${c.toUpperCase()}]`);
  const listing = target.ticker ? undefined : new RegExp(`(?<![A-Za-z0-9])${tgtCore}(?:\\s+[A-Z][\\w&.'’-]*){0,3}?(?:,?\\s+(?:[Ii][Nn][Cc]|[Cc][Oo][Rr][Pp]|[Ll][Tt][Dd]|LLC|[Ll]imited|[Cc]orporation|[Pp][Ll][Cc])\\.?)?\\s*(?:\\([^()]*["“][^()]*\\)\\s*)?\\(([^()]*:[^()]*)\\)`).exec(flatten(text).slice(0, 8000))?.[1];
  const ABROAD = /^(?:TSXV?|TSX-V|CSE|ASX|LSE|AIM|NEO|Euronext|SIX|HKEX|SGX|JSE|TASE)$/;
  const targetListedAbroad = target.exchange
    ? ABROAD.test(target.exchange)
    : (!!listing && /\b(?:TSXV?|TSX-V|CSE|ASX|LSE|AIM|NEO|Euronext|SIX|HKEX|SGX|JSE|TASE)\s*:/.test(listing) && !/\b(?:NYSE|NASDAQ|Nasdaq|Cboe)\b/.test(listing)) || (!target.ticker && circularAbroad(flatten(text), target.name));
  // A target the release quotes over the counter: "Kineta, Inc. (OTC Pink: KANT)". Not a seller's listing named beside it.
  const targetOnOtc = target.exchange ? /^OTC/.test(target.exchange) : !!listing && /\b(?:OTC\w*(?:\s+(?:Pink|Markets?))?|OTCMKTS)\s*:/.test(listing) && !/\b(?:NYSE|NASDAQ|Nasdaq|Cboe)\b/.test(listing);
  const pricePerShare = extractPrice(terms);
  const consideration = extractConsideration(terms);
  // The thing amended follows within three words ("Announce Amended Merger Agreement", "Increases Offer", "Amendment and
  // Extension to Merger Agreement"). Not money raised ("Syros to Raise Approximately $190 Million Through Merger with TYME"), nor another subject
  // before a deal named later ("Tenable Increases Focus on Cloud Security with Agreement to Acquire … Ermetic", "CECO
  // Environmental Raises Full Year 2023 Outlook, Announces Acquisition of Kemco Systems"): an amendment creates no record.
  const amended = /\b(?:amend(?:s|ed|ment)?|revis(?:e|es|ed)|increas(?:e|es|ed)|rais(?:e|es|ed)(?!\s+(?:(?:approximately|about|over|up\s+to|more\s+than|nearly)\s+)?(?:US)?\$)|improved|sweeten\w*)\s+(?:(?:to|its|the|their|an?|of)\s+)?(?:[\w&'’-]+\s+){0,3}?(?:offers?|bids?|price|proposals?|merger|agreements?|consideration|terms)\b/i.test(headline);

  return {
    kind,
    headline,
    acquirer: { ...acquirer, name: acquirer.name.replace("Clayton Dubilier & Rice", "Clayton, Dubilier & Rice") },
    target,
    ...(announcedOn ? { announcedOn } : {}),
    // A closing release's own day: the deal closed then, not on the 8-K's filing day.
    ...(kind === "completion" && dateline ? { releasedOn: dateline } : {}),
    ...(datedByLine ? { datedByLine: true } : {}),
    ...(buyInOf(text) != null ? { buyIn: buyInOf(text)! } : {}),
    ...(kind === "completion" && !announcedOn && saysAnnouncedEarlier(text) ? { announcedEarlier: true } : {}),
    ...(kind === "completion" && (!announcedOn || datedByLine) && !saysAnnouncedEarlier(text) && saysCompleted(text) ? { completedWording: true } : {}),
    ...(targetListedAbroad ? { targetListedAbroad } : {}),
    ...(targetOnOtc ? { targetOnOtc } : {}),
    privateTarget: isPrivateTarget(target.name, intro, target.ticker),
    pricePerShare,
    premiumPct: extractPremium(terms),
    valueUsd: value?.usd ?? null,
    valueKind: value?.kind ?? null,
    consideration,
    ...advisors,
    ...(opensAsResults(flatten(text)) ? { resultsReport: true } : {}),
    ...(amended ? { amended: true } : {}),
    // A release announcing the amended agreement, all cash: its lower price is the deal's ("Amendment to Merger Agreement": Battalion, $9.80 to $7.00).
    // A rival's lower figure in a target's letter (Vacasa's Davidson Kempner $5.83) has no such words; applyParsed still checks the buyer.
    ...(amended && pricePerShare != null && consideration === "Cash" && /\b(?:Amendment\s+to\s+(?:the\s+)?Merger\s+Agreement|Amended\s+and\s+Restated\s+Merger\s+Agreement|amended\s+merger\s+agreement)\b/i.test(flatten(text).slice(0, 1500)) ? { priceCut: true } : {}),
    // ("IAC's Dotdash to Acquire Meredith Corporation's National Media Group": holders got $42.18 from IAC, and Gray bought the rest.)
    ...(/['’]s\s(?:[A-Z][\w&-]*\s){0,3}Media Group\b/.test(headline) ? { partOfTarget: true } : {}),
  };
}

