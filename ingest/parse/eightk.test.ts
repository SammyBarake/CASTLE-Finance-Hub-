import { describe, expect, it } from "vitest";
import { htmlToText } from "../text";
import { definedEntities, extractMergerPrice, item101, parseMergerItem, parseReleaseDoc, raisedPrice, reducedPrice } from "./eightk";
import { extractConsideration, parsePressRelease } from "./press";

// Synthetic Item 1.01 sections in the style of real merger 8-Ks.
const TARGET_SIDE = `UNITED STATES SECURITIES AND EXCHANGE COMMISSION FORM 8-K
Item 1.01 Entry into a Material Definitive Agreement.
Agreement and Plan of Merger
On December 1, 2025, Keystone Events, Inc., a Delaware corporation (the "Company"), entered into an Agreement and Plan of Merger (the "Merger Agreement") with Nimbus US Inc., a Delaware corporation ("Parent") and a wholly owned subsidiary of Nimbus S.p.A. ("Nimbus"), and Everest Merger Sub Inc., a Delaware corporation and a wholly owned subsidiary of Parent ("Merger Sub"), pursuant to which Merger Sub will merge with and into the Company, with the Company surviving as a wholly owned subsidiary of Parent (the "Merger"). At the effective time, each share of Class A common stock, par value $0.00001 per share, of the Company shall be converted into the right to receive $4.50 in cash, without interest.
Item 9.01 Financial Statements and Exhibits.`;

const SPONSOR_SHELL = `Item 1.01. Entry into Material Definitive Agreement.
On November 16, 2025, Harbor Packaging Corporation, a Delaware corporation (the "Company"), entered into an Agreement and Plan of Merger (the "Merger Agreement") with Anchor Purchaser, LLC, a Delaware limited liability company ("Parent") that is affiliated with Clayton, Dubilier & Rice, LLC ("CD&R"), and Anchor Merger Sub, Inc., a Delaware corporation and a wholly owned subsidiary of Parent ("Merger Sub"), pursuant to which Merger Sub will be merged with and into the Company (the "Merger"). Each share of common stock, $0.10 par value per share, will be automatically converted into the right to receive cash in an amount equal to $42.15 in cash without interest (the "Merger Consideration").
Item 5.03 Amendments.`;

const TENDER = `Item 1.01 Entry into a Material Definitive Agreement.
On September 10, 2026, Bluebird Auctions Inc., a Delaware corporation ("Bluebird"), entered into an Agreement and Plan of Merger (the "Merger Agreement") with Northwind, Inc., a Delaware corporation ("Parent"), and Apple Merger Sub, Inc., a Delaware corporation ("Merger Sub"). Parent will cause Merger Sub to commence a cash tender offer to acquire all of Bluebird's outstanding shares of common stock, par value $0.001 per share ("Bluebird Stock"), for $10.50 per share, net to the seller in cash, without interest.
Item 8.01 Other Events.`;

const NOT_A_MERGER = `Item 1.01 Entry into a Material Definitive Agreement.
On March 3, 2026, the Company entered into a Credit Agreement with Bank of Somewhere, N.A. providing a $500 million revolving facility.
Item 2.03 Creation of a Direct Financial Obligation.`;

describe("parseMergerItem", () => {
  it("parses a target-side merger 8-K", () => {
    const p = parseMergerItem(TARGET_SIDE, { filerName: "Keystone Events, Inc.", filerTickers: ["KEYS"] })!;
    expect(p.target.name).toBe("Keystone Events, Inc.");
    expect(p.acquirer.name).toBe("Nimbus US Inc.");
    expect(p.pricePerShare).toBe(4.5);
    expect(p.consideration).toBe("Cash");
  });

  it("names the sponsor behind a shell buyer", () => {
    const p = parseMergerItem(SPONSOR_SHELL, { filerName: "HARBOR PACKAGING CORP", filerTickers: ["HPC"] })!;
    expect(p.acquirer.name).toBe("Clayton, Dubilier & Rice, LLC");
    expect(p.target.name).toBe("Harbor Packaging Corporation");
    expect(p.pricePerShare).toBe(42.15);
  });

  it("doesn't take a holder who signed a support agreement for the buyer", () => {
    const text = `Item 1.01 Entry into a Material Definitive Agreement.
On September 17, 2025, Lakeside Bio, Inc., a Delaware corporation (the "Company"), entered into an Agreement and Plan of Merger (the "Merger Agreement"), by and among the Company, Rocher Holdings, Inc., a Delaware corporation ("Parent"), and Bluefin Merger Subsidiary, Inc., a Delaware corporation and a wholly owned subsidiary of Parent ("Merger Sub"). Merger Sub will merge with and into the Company, and each share will be converted into the right to receive $14.50 in cash.
Tender and Support Agreement. Concurrently with the execution of the Merger Agreement, certain funds affiliated with Ravine Capital Management, L.P. (collectively, the "Supporting Stockholders") entered into a tender and support agreement with Parent.`;
    const p = parseMergerItem(text, { filerName: "Lakeside Bio, Inc.", filerTickers: ["LKBO"] })!;
    expect(p.acquirer.name).toBe("Rocher Holdings, Inc.");
  });

  it("parses a tender-offer deal with a named target", () => {
    const p = parseMergerItem(TENDER, { filerName: "Bluebird Auctions Inc.", filerTickers: ["BLBD"] })!;
    expect(p.target.name).toBe("Bluebird Auctions Inc.");
    expect(p.acquirer.name).toBe("Northwind, Inc.");
    expect(p.pricePerShare).toBe(10.5);
  });

  it("handles a tender offer with Purchaser and an Ultimate Parent", () => {
    const text = `Item 1.01 Entry into a Material Definitive Agreement.
On January 19, 2026, Redwood Bio, Inc., a Delaware corporation (the "Company"), entered into an Agreement and Plan of Merger (the "Merger Agreement") by and among the Company, Glaxo Holdings LLC, a Delaware limited liability company ("Parent"), Redrose Acquisition Co., a Delaware corporation ("Purchaser"), and, solely for purposes of Section 8.11 of the Merger Agreement, GSK plc ("Ultimate Parent"). Parent will cause Purchaser to commence a cash tender offer (the "Offer"). Following the Offer, Purchaser will merge with and into the Company, with the Company surviving as a wholly owned subsidiary of Parent.
Item 9.01 Exhibits.`;
    const p = parseMergerItem(text, { filerName: "Redwood Bio, Inc.", filerTickers: ["RDWD"] })!;
    expect(p.target.name).toBe("Redwood Bio, Inc.");
    expect(p.acquirer.name).toBe("GSK plc");
  });

  it("names the buyer when it is defined by its own name, not 'Parent'", () => {
    const text = `Item 1.01. Entry Into a Material Definitive Agreement.
On December 17, 2025, Lecturely, Inc. (the "Company" or "Lecturely") entered into an Agreement and Plan of Merger (the "Merger Agreement") with Coursebook, Inc. ("Coursebook") and Chess Merger Sub, Inc., a direct wholly owned subsidiary of Coursebook ("Merger Sub"). Merger Sub will merge with and into Lecturely (the "Merger"), with Lecturely surviving as a wholly owned subsidiary of Coursebook. Each share will be converted into the right to receive 0.800 shares of common stock of Coursebook.
Item 9.01 Exhibits.`;
    const p = parseMergerItem(text, { filerName: "Lecturely, Inc.", filerTickers: ["LECT"] })!;
    expect(p.target.name).toBe("Lecturely, Inc.");
    expect(p.acquirer.name).toBe("Coursebook, Inc.");
    expect(p.consideration).toBe("Stock");
  });

  it("reads a direct bank merger (target merges into the buyer)", () => {
    const text = `Item 1.01 Entry into a Material Definitive Agreement.
On October 27, 2025, Sunrise Capital Bancorp ("Sunrise") and Foundation Bank Inc. ("Foundation") entered into an Agreement and Plan of Merger (the "Merger Agreement") pursuant to which Foundation will merge with and into Sunrise, with Sunrise continuing as the surviving corporation (the "Merger").
Item 9.01 Exhibits.`;
    const p = parseMergerItem(text, { filerName: "Foundation Bank Inc.", filerTickers: ["FNDB"] })!;
    expect(p.target.name).toBe("Foundation Bank Inc.");
    expect(p.acquirer.name).toBe("Sunrise Capital Bancorp");
  });

  it("handles long clauses before 'will be merged with and into'", () => {
    const text = `Item 1.01 Entry into a Material Definitive Agreement.
On February 22, 2026, Evergreen Home Health, Inc., a Delaware corporation (the "Company"), entered into an Agreement and Plan of Merger (the "Merger Agreement"), pursuant to which the Company will be acquired by Anchor Parent, LLC, a Delaware limited liability company ("Parent"), an affiliate of Kinderhook Industries ("Kinderhook"). Anchor Merger Sub, Inc., a Delaware corporation ("Merger Sub") and a wholly owned subsidiary of Parent, will be merged with and into the Company.
Item 9.01 Exhibits.`;
    const p = parseMergerItem(text, { filerName: "Evergreen Home Health, Inc.", filerTickers: ["EHH"] })!;
    expect(p.target.name).toBe("Evergreen Home Health, Inc.");
    expect(p.acquirer.name).toBe("Kinderhook Industries");
  });

  it("ignores non-merger material agreements", () => {
    expect(item101(NOT_A_MERGER)).toBeNull();
    expect(parseMergerItem(NOT_A_MERGER, { filerName: "Acme", filerTickers: [] })).toBeNull();
  });

  it("does not read par values as the price", () => {
    expect(extractMergerPrice("par value $0.00001 per share, shall be converted into the right to receive $4.50 in cash")).toBe(4.5);
  });

  it("reads the cash price, not the CVR's contingent payment", () => {
    const s = `Purchaser will commence a tender offer to acquire all of the outstanding shares of common stock of the Company, par value $0.0001 per share (the "Shares"), for (i) $8.50 per Share, net to the seller in cash, without interest (the "Closing Amount"), plus (ii) one contingent value right per Share (a "CVR") which represents the right to receive up to $3.50 per Share upon the satisfaction of specified milestones, net to the seller in cash.`;
    expect(extractMergerPrice(s)).toBe(8.5);
  });

  it("reads 'for a purchase price of $X per share' (Cerner)", () => {
    expect(extractMergerPrice(`Merger Subsidiary will commence a cash tender offer (the "Offer") to acquire all of the issued and outstanding shares of the Company's common stock for a purchase price of $95.00 per share, net to the holders thereof in cash (the "Offer Price")`)).toBe(95);
    expect(extractMergerPrice(`Purchaser will commence a cash tender offer to purchase all of the outstanding shares of common stock of the Company at a price of $3.15 per share, or as otherwise adjusted pursuant to the Merger Agreement (the "Offer Price"), net to the seller in cash, without interest`)).toBe(3.15);
  });
});

describe("parseMergerItem: defined securities are not parties", () => {
  const BUYER_SIDE = `Item 1.01 Entry into a Material Definitive Agreement.
On September 28, 2025, RYVYL Inc., a Nevada corporation (the "Company"), entered into an Agreement and Plan of Merger (the "Merger Agreement") with RTB Merger Sub, Inc., a Delaware corporation and wholly owned subsidiary of the Company ("Merger Sub"), and RTB Digital, Inc., a Delaware corporation ("RTB").
Merger and Merger Consideration. The Merger Agreement provides that Merger Sub will merge with and into RTB (the "Merger"), with RTB surviving the merger as a wholly owned subsidiary of the Company. Prior to the effective time, the holders of RTB's preferred stock (the "RTB Preferred Stock") shall exchange or convert all of their shares of RTB Preferred Stock for shares of RTB's common stock.
Item 9.01 Financial Statements and Exhibits.`;
  it("takes the filer as buyer, not the target's preferred stock", () => {
    const p = parseMergerItem(BUYER_SIDE, { filerName: "RYVYL Inc.", filerTickers: ["RVYL"] })!;
    expect(p.target.name).toBe("RTB Digital, Inc.");
    expect(p.acquirer.name).toBe("RYVYL Inc.");
  });
});
describe("parseMergerItem: older filings and partnerships", () => {
  const ctx = { filerName: "TransMontaigne Partners L.P.", filerTickers: [] };

  it("reads a sponsor buying its MLP: a shared first word, a Conflicts Committee, a price per unit", () => {
    const text = `Item 1.01 Entry into a Material Definitive Agreement.
On July 25, 2022, Harbor USA, Inc., a Delaware corporation ("Parent"), Harbor Midstream LP Holdings LLC, a Delaware limited liability company and indirect wholly owned subsidiary of Parent ("Holdings"), Sonic Enterprises LLC, a Delaware limited liability company and indirect wholly owned subsidiary of Parent ("Merger Sub"), Harbor Midstream Partners, L.P., a Delaware limited partnership (the "Partnership"), and Harbor Midstream Partners GP LLC, a Delaware limited liability company and the general partner of the Partnership (the "General Partner"), entered into an Agreement and Plan of Merger (the "Merger Agreement"), pursuant to which Merger Sub will merge with and into the Partnership (the "Merger").
At the effective time of the Merger, each common unit other than Common Units owned by Parent ("Public Common Units"), will be converted into the right to receive $15.85 per Public Common Unit in cash, without any interest thereon. The Common Units owned by Parent and the Preferred Units shall remain outstanding as Common Units and Preferred Units, respectively.
The Conflicts Committee (the "Conflicts Committee") of the board of directors of the General Partner has approved the Merger Agreement.
Item 9.01 Financial Statements and Exhibits.`;
    const p = parseMergerItem(text, { filerName: "Harbor Midstream Partners, L.P.", filerTickers: [] })!;
    expect(p.target.name).toBe("Harbor Midstream Partners, L.P.");
    expect(p.acquirer.name).toBe("Harbor USA, Inc.");
    expect(p.pricePerShare).toBe(15.85);
    expect(definedEntities(text.slice(0, 3000)).map((e) => e.nick)).not.toContain("Conflicts Committee");
  });

  it("reads a partnership target defined as \"the Partnership\"", () => {
    const text = `Item 1.01 Entry into a Material Definitive Agreement.
On October 8, 2018, TransMontaigne Partners L.P., a Delaware limited partnership (the "Partnership"), entered into an Agreement and Plan of Merger (the "Merger Agreement") with Kestrel Energy Holdings LLC, a Delaware limited liability company ("Parent"), and Kestrel Merger Sub LLC ("Merger Sub"), pursuant to which Merger Sub will merge with and into the Partnership, with the Partnership surviving as a subsidiary of Parent. Each common unit will be converted into the right to receive $41.00 in cash.
Item 9.01 Financial Statements and Exhibits.`;
    const p = parseMergerItem(text, ctx)!;
    expect(p.target.name).toBe("TransMontaigne Partners L.P.");
    expect(p.acquirer.name).toBe("Kestrel Energy Holdings LLC");
    expect(p.pricePerShare).toBe(41);
  });

  it("reads the Company merging into a merger sub as the target", () => {
    const text = `Item 1.01. Entry into a Material Definitive Agreement.
On March 31, 2026, Bluebird & Co., Inc., a Delaware corporation (the "Company") entered into an Agreement and Plan of Merger (the "Merger Agreement") among Crestline Midco, Inc., a Delaware corporation ("Parent"), Crestline Merger Sub, Inc., a Delaware corporation and a wholly-owned Subsidiary of Parent, ("Corp Merger Sub"), and Bluebird Group, LLC ("Group LLC"). Pursuant to the Merger Agreement, the Company will merge with and into Corp Merger Sub (the "Company Merger"), and each share of Class A common stock of the Company will be converted into the right to receive $12.85 in cash.
Item 9.01 Financial Statements and Exhibits.`;
    const p = parseMergerItem(text, { filerName: "Bluebird & Co., Inc.", filerTickers: [] })!;
    expect(p.target.name).toBe("Bluebird & Co., Inc.");
    expect(p.acquirer.name).toBe("Crestline Midco, Inc.");
    expect(p.pricePerShare).toBe(12.85);
  });

  it("reads defined terms written with Windows-1252 quote entities (2018–2019 filings)", () => {
    const html = `<html><body><p>Item 1.01 Entry into a Material Definitive Agreement.</p><p>On January 5, 2019, Eli Lilly and Company, an Indiana corporation (&#147;Parent&#148;), Bowfin Acquisition Corporation, a Delaware corporation and a wholly owned subsidiary of Parent (&#147;Purchaser&#148;), and Loxo Oncology, Inc., a Delaware corporation (the &#147;Company&#148;), entered into an Agreement and Plan of Merger (the &#147;Merger Agreement&#148;). Purchaser will commence a tender offer to acquire all of the outstanding shares of common stock of the Company for $235.00 per share, net to the seller in cash, and Purchaser will then merge with and into the Company.</p><p>Item 9.01 Financial Statements and Exhibits.</p></body></html>`;
    const p = parseMergerItem(htmlToText(html), { filerName: "Loxo Oncology, Inc.", filerTickers: [] })!;
    expect(p.target.name).toBe("Loxo Oncology, Inc.");
    expect(p.acquirer.name).toBe("Eli Lilly and Company");
    expect(p.pricePerShare).toBe(235);
  });
});

// Shapes found by the October 2026 big-deal check (merger-proxy filers with no deal); synthetic text in their style.
describe("parseMergerItem: structures the big-deal check found", () => {
  const item = (body: string) => `Item 1.01 Entry into a Material Definitive Agreement.\n${body}\nItem 9.01 Financial Statements and Exhibits.`;

  it("reads a bank merger where the named target merges into the buyer", () => {
    const p = parseMergerItem(
      item(`On April 18, 2026, Harbor Bancorp, a Delaware corporation ("Harbor"), entered into an Agreement and Plan of Merger (the "Merger Agreement") with Lighthouse Financial Corporation, a Delaware corporation ("Lighthouse"). The Merger Agreement provides that, upon the terms and subject to the conditions set forth therein, Harbor will merge with and into Lighthouse (the "Merger"), with Lighthouse as the surviving corporation. Following the Merger, Harbor's wholly-owned subsidiary, Harbor National Bank, will merge with and into Lighthouse's wholly-owned subsidiary, Lighthouse Bank (the "Bank Merger").`),
      { filerName: "Harbor Bancorp", filerTickers: [] },
    )!;
    expect(p.target.name).toBe("Harbor Bancorp");
    expect(p.acquirer.name).toBe("Lighthouse Financial Corporation");
  });

  it('reads a defined term between the verb and "with and into", and a dash in the heading', () => {
    const p = parseMergerItem(
      `Item 1.01 - Entry into a Material Definitive Agreement Merger Agreement On October 10, 2026, Ridge Natural Resources Company, a Delaware corporation (the "Company" or "Ridge"), entered into an Agreement and Plan of Merger (the "Merger Agreement") with Atlas Oil Corporation, a New Jersey corporation ("Parent" or "Atlas"), and SPQR, LLC, a wholly-owned subsidiary of Parent ("Merger Sub"). Merger Sub will merge (the "Merger") with and into the Company, with the Company surviving the Merger as a wholly owned subsidiary of Parent. Item 9.01 Exhibits.`,
      { filerName: "RIDGE NATURAL RESOURCES CO", filerTickers: [] },
    )!;
    expect(p.target.name).toBe("Ridge Natural Resources Company");
    expect(p.acquirer.name).toBe("Atlas Oil Corporation");
  });

  it("reads an Irish scheme of arrangement under a Transaction Agreement", () => {
    const p = parseMergerItem(
      item(`On December 11, 2026, Meadow Therapeutics plc, a public limited company incorporated under the laws of Ireland (the "Company"), entered into a Transaction Agreement (the "Transaction Agreement") by and among the Company, Summit Inc., a Delaware corporation ("Parent"), and Pillar Limited, a wholly owned subsidiary of Parent ("Acquirer Sub"). Under the terms of the Transaction Agreement, Acquirer Sub will acquire the Company (the "Acquisition") pursuant to a scheme of arrangement under the Companies Act 2014 of Ireland (the "Scheme"). Holders of the ordinary shares of the Company will be entitled to receive $116.50 in cash per Share (the "Consideration").`),
      { filerName: "Meadow Therapeutics plc", filerTickers: [] },
    )!;
    expect(p.target.name).toBe("Meadow Therapeutics plc");
    expect(p.acquirer.name).toBe("Summit Inc.");
    expect(p.pricePerShare).toBe(116.5);
  });

  it("names the consortium behind newly formed buyers in a UK scheme", () => {
    const p = parseMergerItem(
      item(`On March 28, 2026, Orbit Holdings plc, a public limited company formed under the laws of England and Wales (the "Company" or "Orbit"), entered into a Transaction Agreement (the "Transaction Agreement") by and among the Company, Neptune Intermediate Jersey Limited, a private limited company ("Parent"), and Neptune BidCo US Inc., a Delaware corporation and a wholly owned subsidiary of Parent ("Purchaser"), pursuant to which the Purchaser will acquire the issued and to be issued ordinary share capital of the Company by way of a scheme of arrangement (the "Scheme"). Parent and Purchaser are newly-formed entities established by a consortium of private investment funds led by funds affiliated with Elliott Investment Management L.P. and Brookfield Asset Management (the "Consortium").`),
      { filerName: "Orbit Holdings plc", filerTickers: [] },
    )!;
    expect(p.target.name).toBe("Orbit Holdings plc");
    expect(p.acquirer.name).toBe("Elliott Investment Management and Brookfield Asset Management");
  });

  it('keeps a name with an honorific period and a second defined term ("Mr. Cooper" or the "Company")', () => {
    const p = parseMergerItem(
      item(`On March 31, 2026, Rocket Companies, Inc. ("Rocket") entered into an Agreement and Plan of Merger (the "Merger Agreement") by and among Rocket, Maverick Merger Sub, Inc., a newly formed Delaware corporation and a direct, wholly owned subsidiary of Rocket ("Maverick Merger Sub"), Maverick Merger Sub 2, LLC, a direct wholly owned subsidiary of Rocket ("Forward Merger Sub"), and Mr. Cooper Group Inc., a Delaware corporation ("Mr. Cooper" or the "Company"). Maverick Merger Sub will merge with and into Mr. Cooper (the "Maverick Merger"), with Mr. Cooper surviving, and immediately following, Mr. Cooper will merge with and into Forward Merger Sub.`),
      { filerName: "Mr. Cooper Group Inc.", filerTickers: [] },
    )!;
    expect(p.target.name).toBe("Mr. Cooper Group Inc.");
    expect(p.acquirer.name).toBe("Rocket Companies, Inc.");
  });

  it("reads a partnership name followed by its listing, and prefers the merger into the filer over an OpCo merger", () => {
    const mlp = parseMergerItem(
      item(`On May 14, 2026, Otter Midstream Partners, L.P. (NYSE: OMP), a Delaware limited partnership ("Otter"), entered into an Agreement and Plan of Merger (the "Merger Agreement") with Plains Gas, Inc., an Oklahoma corporation (NYSE: PGI) ("Plains"), and River Merger Sub, LLC, a wholly owned subsidiary of Plains ("Merger Sub"). Merger Sub will merge with and into Otter (the "Merger"), with Otter continuing as a wholly owned subsidiary of Plains.`),
      { filerName: "Otter Midstream Partners, L.P.", filerTickers: [] },
    )!;
    expect(mlp.target.name).toBe("Otter Midstream Partners, L.P.");
    expect(mlp.acquirer.name).toBe("Plains Gas, Inc.");
    const opco = parseMergerItem(
      item(`On March 1, 2026, Radial Infrastructure, Inc., a Delaware corporation (the "Company"), entered into an Agreement and Plan of Merger (the "Merger Agreement") with APW OpCo LLC ("OpCo"), Chord Parent, Inc. ("Parent"), Chord Merger Sub I, Inc. ("Merger Sub I"), and Chord Merger Sub II, LLC ("Merger Sub II"). (a) Merger Sub II will be merged with and into OpCo (the "OpCo Merger"), and (b) Merger Sub I will be merged with and into the Company (the "Company Merger"). Each share will be converted into the right to receive $15.00 in cash.`),
      { filerName: "Radial Infrastructure, Inc.", filerTickers: [] },
    )!;
    expect(opco.target.name).toBe("Radial Infrastructure, Inc.");
    expect(opco.pricePerShare).toBe(15);
  });

  it('reads a two-step bank deal ("will acquire Weston in two steps")', () => {
    const p = parseMergerItem(
      item(`On February 3, 2026, Weston Financial Corporation, a Delaware corporation ("Weston"), entered into a Transaction Agreement (the "Transaction Agreement") with Banco Iberico, S.A., a Spanish sociedad anónima ("Banco Iberico"), and a wholly owned subsidiary of Weston (the "Weston Subsidiary"). The Transaction Agreement provides that Banco Iberico will acquire Weston in two steps. First, Weston will merge with and into the Weston Subsidiary (the "Merger"). Second, Banco Iberico will acquire all outstanding shares of the Weston Subsidiary through a statutory share exchange.`),
      { filerName: "WESTON FINANCIAL CORP", filerTickers: [] },
    )!;
    expect(p.target.name).toBe("Weston Financial Corporation");
    expect(p.acquirer.name).toBe("Banco Iberico, S.A.");
  });

  it('names the sponsor from "acquisition of the Company by affiliates of …" and reads "by and among the Company, X"', () => {
    const p = parseMergerItem(
      item(`On February 4, 2026, CoreMap, Inc., a Delaware corporation (the "Company"), entered into an Agreement and Plan of Merger (the "Merger Agreement"), dated February 4, 2026, by and among the Company, Celestial-Saturn Parent Inc., a Delaware corporation ("Parent"), and Celestial-Saturn Merger Sub Inc., a Delaware corporation ("Acquisition Sub"), providing for the acquisition of the Company by affiliates of Stone Point Capital Partners and Insight Partners, subject to the terms and conditions set forth therein (the "Merger"). The Board approved the Merger of Acquisition Sub with and into the Company. Each share will be converted into the right to receive $80.00 in cash.`),
      { filerName: "CoreMap, Inc.", filerTickers: [] },
    )!;
    expect(p.target.name).toBe("CoreMap, Inc.");
    expect(p.acquirer.name).toBe("Stone Point Capital Partners and Insight Partners");
    expect(p.pricePerShare).toBe(80);
  });

  it("takes the other side, not its merger sub, as buyer when the filer merges into that sub; ignores defined agreements", () => {
    const moe = parseMergerItem(
      item(`On May 20, 2026, Valley Communities, Inc., a Maryland corporation ("Valley"), Summit Residential, a Maryland real estate investment trust ("Summit Residential"), and Canopy Merger Sub LLC, a direct wholly owned subsidiary of Summit Residential ("Merger Sub"), entered into an Agreement and Plan of Merger (the "Merger Agreement"). At the Effective Time, Valley will merge with and into Merger Sub, with Merger Sub being the surviving entity (the "Merger").`),
      { filerName: "VALLEY COMMUNITIES INC", filerTickers: [] },
    )!;
    expect(moe.target.name).toBe("Valley Communities, Inc.");
    expect(moe.acquirer.name).toBe("Summit Residential");
    const endo = parseMergerItem(
      item(`On March 13, 2026, Indo, Inc. (the "Company" or "Indo"), entered into a Transaction Agreement (the "Transaction Agreement"), with Mallard plc, an Irish public limited company ("Mallard"), and Salvare Merger Sub LLC, a wholly owned subsidiary of Mallard ("Merger Sub"). The Transaction Agreement provides that Merger Sub will merge with and into the Company.`),
      { filerName: "Indo, Inc.", filerTickers: [] },
    )!;
    expect(endo.acquirer.name).toBe("Mallard plc");
  });

  it("reads a buyer whose description holds a parenthesis, and a lower-case web name", () => {
    const dutch = parseMergerItem(
      item(`On June 10, 2026, Grubby Inc., a Delaware corporation (the "Company"), entered into an Agreement and Plan of Merger with Fast Eat Takeaway.com N.V., a public limited liability company (naamloze vennootschap) incorporated under the laws of the Netherlands ("Parent"), and Checkers Merger Sub I, Inc. ("Merger Sub I"). Merger Sub I will merge with and into the Company.`),
      { filerName: "Grubby Inc.", filerTickers: [] },
    )!;
    expect(dutch.acquirer.name).toBe("Fast Eat Takeaway.com N.V.");
    const web = parseMergerItem(
      item(`On June 9, 2026, Tableau Lab, Inc., a Delaware corporation (the "Company"), entered into an Agreement and Plan of Merger with salesforce.com, inc., a Delaware corporation ("Parent"), and Sausalito Acquisition Corp., a wholly owned subsidiary of Parent ("Merger Sub"). Merger Sub will merge with and into the Company.`),
      { filerName: "Tableau Lab, Inc.", filerTickers: [] },
    )!;
    expect(web.acquirer.name).toMatch(/^salesforce\.com, inc/);
  });

  it("keeps a lower-case brand whole with its legal form", () => {
    const p = parseMergerItem(
      item(`On July 26, 2026, Bluebird Biosciences, Inc., a Delaware corporation (the " Company "), entered into an Agreement and Plan of Merger (the " Merger Agreement ") with argenx BV, a private company with limited liability ( besloten vennootschap ) organized under Belgian Law (" Parent "), and Avena Merger Sub Inc., a Delaware corporation and a wholly owned subsidiary of Parent (" Purchaser "). The Merger Agreement provides for a tender offer followed by a merger of Purchaser with and into the Company, for $77.00 per Share, net to the seller in cash.`),
      { filerName: "Bluebird Biosciences, Inc.", filerTickers: [] },
    )!;
    expect(p.acquirer.name).toBe("argenx BV");
    expect(p.target.name).toBe("Bluebird Biosciences, Inc.");
  });

  it("takes the merger subs' parent, not the target's own operating partnership (Up-C)", () => {
    const p = parseMergerItem(
      item(`On October 12, 2026, Bluebird Inc., a Delaware corporation (" Bluebird " or the " Company "), entered into an Agreement and Plan of Merger (the " Merger Agreement ") by and among the Company, Buzz Holdings L.P., (" Opco "), a Delaware limited partnership, Ithaca Holdco, Inc., a Delaware corporation (" Ithaca "), Oak Merger Sub 1, Inc., a Delaware corporation and a wholly owned subsidiary of Ithaca (" Merger Sub 1 "), and Oak Merger Sub 2, LLC, a Delaware limited liability company and a wholly owned subsidiary of Ithaca (" Merger Sub 2 "). Merger Sub 1 will merge with and into the Company (the " Corporate Merger "), and Merger Sub 2 will merge with and into Opco (the " Opco Merger ").`),
      { filerName: "Bluebird Inc.", filerTickers: [] },
    )!;
    expect(p.acquirer.name).toBe("Ithaca Holdco, Inc.");
    expect(p.target.name).toBe("Bluebird Inc.");
  });

  it("strips an earlier party's defined term from the front of the next name", () => {
    const p = parseMergerItem(
      item(`On June 15, 2026, Perrin Apparel International, Inc. ("Perrin" or the "Company") entered into an Agreement and Plan of Merger, by and among Perrin, Feld Holdings LLC, a Delaware limited liability company ("Parent"), and GF Merger Sub, Inc., a wholly-owned subsidiary of Parent ("Merger Sub"), providing for the merger of Merger Sub with and into the Company. Each share will be converted into the right to receive $27.50 in cash.`),
      { filerName: "Perrin Apparel International, Inc.", filerTickers: [] },
    )!;
    expect(p.target.name).toBe("Perrin Apparel International, Inc.");
    expect(p.acquirer.name).toBe("Feld Holdings LLC");
  });
  it("reads a merger split by a clause, before the bank merger that follows", () => {
    const t = `Item 1.01 Entry into a Material Definitive Agreement. On March 31, 2025, Lakeshore Bancshares, Inc. ("Lakeshore"), the parent company of Lakeshore Bank ("Lakeshore Bank"), and Ridgeview Financial Corporation ("Ridgeview"), the parent company of RidgeBank ("RidgeBank"), entered into an Agreement and Plan of Merger (the "Agreement"), pursuant to which: (a) Lakeshore will, subject to the terms and conditions set forth in the Agreement, merge with and into Ridgeview (the "Corporate Merger"), with Ridgeview as the surviving corporation and (b) immediately following the Corporate Merger, Lakeshore Bank will merge with and into RidgeBank (the "Bank Merger"). Holders of Lakeshore common stock will have the right to receive 0.800 shares of Ridgeview common stock for each share.`;
    const p = parseMergerItem(t, { filerName: "Lakeshore Bancshares, Inc.", filerTickers: ["LSBK"] })!;
    expect(p.target.name).toBe("Lakeshore Bancshares, Inc.");
    expect(p.acquirer.name).toBe("Ridgeview Financial Corporation");
  });

  it("keeps the target's merger when a new holding company buys both sides", () => {
    const t = `Item 1.01 Entry into a Material Definitive Agreement. On January 2, 2017, Delta Refining Holdings, Inc. ("Delta"), Atlas Energy Partners, Inc. ("Atlas"), Delta Holdco, Inc. ("Holdco"), Delta Merger Sub, Inc. ("Parent Merger Sub") and Atlas Mergeco, Inc. ("Atlas Merger Sub") entered into an Agreement and Plan of Merger (the "Merger Agreement") pursuant to which (i) Parent Merger Sub will, upon the terms and subject to the conditions thereof, merge with and into Delta (the "Parent Merger"), with Delta surviving as a wholly owned subsidiary of Holdco and (ii) Atlas Merger Sub will, upon the terms and subject to the conditions thereof, merge with and into Atlas (the "Atlas Merger"), with Atlas surviving as a wholly owned subsidiary of Holdco.`;
    const p = parseMergerItem(t, { filerName: "Delta Refining Holdings, Inc.", filerTickers: ["DRH"] })!;
    expect(p.target.name).toBe("Atlas Energy Partners, Inc.");
  });
  it("reads a signing 8-K that opens 'As previously announced' as an announcement, with its signing date", () => {
    const signing = `Item 1.01 Entry into a Material Definitive Agreement. As previously announced, on April 26, 2021, Granite Coatings Co. ("Granite" or the "Company") entered into an Agreement and Plan of Merger (the "Merger Agreement") with Gibraltar Parent LLC ("Parent"), a wholly owned subsidiary of Standard Materials Holdings Inc. ("Standard"), and Gibraltar Merger Sub Inc. ("Merger Sub"), pursuant to which Merger Sub will merge with and into the Company (the "Merger"). Each share will be converted into the right to receive $70.00 in cash.`;
    const p = parseMergerItem(signing, { filerName: "Granite Coatings Co.", filerTickers: ["GRC"] })!;
    expect(p.kind).toBe("announcement");
    expect(p.signedOn).toBe("2021-04-26");
    // No date stated: no telling a restatement from the signing, so it stays an update.
    const undated = signing.replace("on April 26, 2021, ", "");
    expect(parseMergerItem(undated, { filerName: "Granite Coatings Co.", filerTickers: ["GRC"] })!.kind).toBe("update");
    // An amendment is always an update.
    const amendment = `Item 1.01 Entry into a Material Definitive Agreement. First Amendment to Agreement and Plan of Merger. As previously announced, on April 26, 2021, Granite Coatings Co. (the "Company") entered into an Agreement and Plan of Merger with Gibraltar Parent LLC ("Parent") and Gibraltar Merger Sub Inc. ("Merger Sub"), pursuant to which Merger Sub will merge with and into the Company.`;
    expect(parseMergerItem(amendment, { filerName: "Granite Coatings Co.", filerTickers: ["GRC"] })!.kind).toBe("update");
  });

  it("reads defined terms printed without quote marks", () => {
    const t = `Item 1.01 Entry into a Material Definitive Agreement. On March 10, 2024, Cobalt Midstream Corporation, a Pennsylvania corporation (the Company), Ridgeline Energy Corporation, a Pennsylvania corporation (Parent), Humpty Merger Sub Inc., a Delaware corporation and an indirect wholly owned subsidiary of Parent (Merger Sub), and Humpty Merger Sub LLC, a Delaware limited liability company (LLC Sub), entered into an Agreement and Plan of Merger (the Merger Agreement), pursuant to which Merger Sub will merge with and into the Company (the First Merger), with the Company surviving the First Merger (the First Step Surviving Corporation) and the First Step Surviving Corporation will merge with and into LLC Sub (the Second Merger). Each share will be converted into the right to receive 0.3504 shares of Parent common stock.`;
    const p = parseMergerItem(t, { filerName: "Cobalt Midstream Corporation", filerTickers: [] })!;
    expect(p.target.name).toBe("Cobalt Midstream Corporation");
    expect(p.acquirer.name).toBe("Ridgeline Energy Corporation");
  });

  it("reads an unquoted alias, and keeps 'Finance and Holdings' in one name", () => {
    const t = `Item 1.01 Entry Into a Material Definitive Agreement. On December 11, 2023, Isotope Bio, Inc., a Delaware corporation (the Company or Isotope), entered into an Agreement and Plan of Merger (the Merger Agreement) with Northgate Finance and Holdings Inc., a Delaware corporation (Parent), and Isochrone Merger Sub Inc., a Delaware corporation and a wholly owned subsidiary of Parent (Merger Sub), pursuant to which Merger Sub will conduct a cash tender offer (the Offer) to acquire any and all of the outstanding shares of the Company for $15.00 in cash per Share. Following the Offer, Merger Sub will merge with and into the Company.`;
    const p = parseMergerItem(t, { filerName: "Isotope Bio, Inc.", filerTickers: [] })!;
    expect(p.target.name).toBe("Isotope Bio, Inc.");
    expect(p.acquirer.name).toBe("Northgate Finance and Holdings Inc.");
  });

  it("never takes a defined group of holders for a party", () => {
    const t = `Item 1.01 Entry into a Material Definitive Agreement. On February 16, 2026, Skyward Industries Group, a Nevada corporation ("SKY"), entered into an Agreement and Plan of Merger (the "Merger Agreement") with Falcon Aero Acquisition, LLC, a Delaware limited liability company ("Falcon"), and Transitory Sub LLC, a Delaware limited liability company and wholly owned Subsidiary of SKY ("Merger Sub"), pursuant to which Merger Sub will merge with and into Falcon, with Falcon continuing as the surviving company in such merger (the "Merger") and a wholly owned Subsidiary of SKY. SKY will issue 94,400,000 shares of SKY Common Stock (the "Merger Consideration") to the holders of the membership interests of Falcon at the Closing (the "Falcon Members").`;
    const p = parseMergerItem(t, { filerName: "Skyward Industries Group", filerTickers: [] });
    expect(p?.acquirer.name ?? "").not.toMatch(/at the Closing/);
  });

  it("does not take the cash part of a cash-and-shares price for the price", () => {
    const t = `Item 1.01 Entry into a Material Definitive Agreement. On September 12, 2023, Willow Paper Company (the "Company") entered into a Transaction Agreement with Sun Packaging plc ("Sun"), Cepheid Holdings Limited ("ListCo") and Sun Merger Sub, LLC ("Merger Sub"). Merger Sub will merge with and into the Company. Each share of Company Common Stock will be converted into the right to receive one ListCo Share and $5.00 in cash (the "Merger Consideration").`;
    expect(extractMergerPrice(t)).toBeNull();
    expect(extractConsideration(t)).toBe("Mixed");
    expect(extractMergerPrice("Each share will be converted into the right to receive $42.15 in cash.")).toBe(42.15);
  });
});

describe("parseMergerItem: a signing that ends an earlier agreement", () => {
  const signing = `Item 1.01 Entry into a Material Definitive Agreement.
On December 14, 2021, R. R. Donnelley & Sons Company, a Delaware corporation (the "Company"), entered into an Agreement and Plan of Merger (the "Merger Agreement"), by and among the Company, Chatham Delta Parent, Inc., a Delaware corporation ("Parent"), and Chatham Delta Acquisition Sub, Inc., a Delaware corporation ("Merger Sub"). Merger Sub will merge with and into the Company. Each share will be converted into the right to receive $10.85 in cash.`;
  const read = (rest: string) => parseMergerItem(`FORM 8-K\n${signing}\n${rest}\nItem 9.01 Financial Statements and Exhibits.`, { filerName: "R. R. Donnelley & Sons Co", filerTickers: [] });

  it("says so when its Item 1.02 ends a merger agreement (RR Donnelley: the Atlas agreement)", () => {
    const p = read(`Item 1.02 Termination of a Material Definitive Agreement. On December 14, 2021, the Company delivered to Atlas Parent a written notice terminating the Atlas Merger Agreement in accordance with its terms.`);
    expect(p).toMatchObject({ kind: "announcement", acquirer: { name: "Chatham Delta Parent, Inc." }, endsEarlierAgreement: true });
  });

  it("reads the other wordings: was terminated, terminated the previously announced agreement", () => {
    expect(read(`Item 1.02. Termination of Material Definitive Agreement. On May 11, 2017, the Agreement and Plan of Merger, dated as of April 9, 2017, by and among the Company and AT&T Inc. (the "AT&T Merger Agreement") was terminated in its entirety.`)?.endsEarlierAgreement).toBe(true);
    expect(read(`Item 1.02 Termination of a Material Definitive Agreement. On January 10, 2020, the Company terminated the previously-announced Agreement and Plan of Merger, dated as of October 30, 2019.`)?.endsEarlierAgreement).toBe(true);
  });

  it("doesn't for another agreement ended under Item 1.02, a right to terminate, or a later item", () => {
    expect(read(`Item 1.02 Termination of a Material Definitive Agreement. In connection with the Merger Agreement, all commitments under the Credit Agreement were terminated.`)?.endsEarlierAgreement).toBeUndefined();
    expect(read(`Item 1.02 Termination of a Material Definitive Agreement. The Company has the right to terminate the Merger Agreement if a superior proposal is received.`)?.endsEarlierAgreement).toBeUndefined();
    expect(read(`Item 1.02 Termination of a Material Definitive Agreement. The Credit Agreement ended.\nItem 8.01 Other Events. The Company terminated the Old Merger Agreement years ago.`)?.endsEarlierAgreement).toBeUndefined();
    expect(read(`Item 8.01 Other Events. Nothing else.`)?.endsEarlierAgreement).toBeUndefined();
  });
});

describe("item101: asset sales", () => {
  it("skips a section whose first agreement is an asset purchase agreement", () => {
    const t = `Item 1.01 Entry into a Material Definitive Agreement. Definitive agreement to sell all assets of Eastfield Insurance. Eastfield Bankshares, Inc. (the "Company") and a wholly owned subsidiary of Arthur Gale & Co. ("Gale") entered into a definitive asset purchase agreement on September 19, 2023 under which Gale agreed to purchase for cash Eastfield Bank's insurance operations. Separately, the Company entered into an Agreement and Plan of Merger with Camden Bancorp ("Camden"), under which Camden will merge with and into the Company. Item 9.01 Financial Statements and Exhibits.`;
    expect(item101(t)).toBeNull();
  });
});

describe("definedEntities: names with a slash", () => {
  it("keeps RE/MAX whole", () => {
    const sec = `Item 1.01 Entry Into a Material Definitive Agreement. On April 26, 2026, RE/MAX Holdings, Inc., a Delaware corporation (the "Company"), entered into an Agreement and Plan of Merger (the "Merger Agreement") by and among the Company, The Real Brokerage Inc., a company existing under the laws of British Columbia ("Parent"), and Wildlife Acquisition I Corp., a Delaware corporation ("Merger Sub"), pursuant to which Merger Sub will merge with and into the Company. Item 9.01`;
    expect(definedEntities(sec).find((e) => e.nick === "Company")?.name).toBe("RE/MAX Holdings, Inc.");
  });
});

describe("the sponsor behind a shell, from an Item 1.01", () => {
  const ctx = { filerName: "Bluebird Software, Inc.", filerTickers: [] };

  it("reads one sponsor's list of funds as that sponsor, where a joint name would be too long to keep (Dayforce)", () => {
    const p = parseMergerItem(
      'Item 1.01 Entry into a Material Definitive Agreement. On August 20, 2025, Bluebird Software, Inc. (the "Company") entered into an Agreement and Plan of Merger (the "Merger Agreement") with Bluejay Parent, LLC ("Parent"), and Bluejay Merger Sub, Inc. ("Merger Sub"), pursuant to which Merger Sub will merge with and into the Company. Parent and Merger Sub are affiliates of Thoma Bravo Fund XVI, L.P., Thoma Bravo Fund XVI-A, L.P., Thoma Bravo Fund XVI-B, L.P., Thoma Bravo Executive Fund XVI, L.P., Thoma Bravo Executive Fund XVI-A, L.P., Thoma Bravo Partners XVI, L.P., Thoma Bravo Partners XVI-A, L.P., Thoma Bravo Fund XVI Global, SCSp and Thoma Bravo UGP, LLC. Each share will be converted into the right to receive $70.00 in cash.',
      ctx,
    );
    expect(p?.acquirer.name).toBe("Thoma Bravo");
    expect(p?.pricePerShare).toBe(70);
  });

  it("reads vehicles managed by a sponsor, and not the lenders named further down (Envestnet)", () => {
    const p = parseMergerItem(
      'Item 1.01 Entry into a Material Definitive Agreement. On July 11, 2024, Bluebird Software, Inc. (the "Company") entered into an Agreement and Plan of Merger with Bluejay Parent, LLC ("Parent"), and Bluejay Merger Sub, Inc. ("Merger Sub"). Parent and Merger Sub are affiliates of vehicles managed or advised by Northwind Capital Private Equity, LP. Pursuant to the Merger Agreement, Merger Sub will be merged with and into the Company. Certain funds managed by Lender Credit Partners have committed to provide debt financing to Parent (the "Debt Financing").',
      ctx,
    );
    expect(p?.acquirer.name).toBe("Northwind Capital Private Equity");
  });
});

describe("amended terms in a merger 8-K (December 2026 research fixes)", () => {
  const ctx = { filerName: "Brightline Software, Inc.", filerTickers: [] };
  const head = `FORM 8-K
Item 1.01 Entry into a Material Definitive Agreement.
`;

  it("reads a raise past a long description of the shares, the par value's period included (Everbridge $28.60 to $35.00)", () => {
    const text = `${head}On February 29, 2024, Brightline Software, Inc. ("Brightline") entered into an Amended and Restated Agreement and Plan of Merger ("A&R Merger Agreement"), by and among Brightline, Project Lantern Parent, LLC ("Parent") and Project Lantern Merger Sub, Inc. ("Merger Sub"), which amends and restates the previously announced Agreement and Plan of Merger, dated as of February 4, 2024. Merger Sub will merge with and into Brightline (the "Merger"). Parent and Merger Sub are affiliates of funds managed by Harbor Peak Capital.
The A&R Merger Agreement increases the consideration to be paid with respect to each share of common stock of Brightline, par value $0.001 per share ("Common Stock"), outstanding immediately prior to the effective time of the Merger (subject to certain exceptions, including shares owned by stockholders who have properly exercised appraisal rights in accordance with Section 262 of the General Corporation Law of the State of Delaware) from $28.60 per share in cash to $35.00 per share in cash, without interest thereon.
Item 9.01 Financial Statements and Exhibits.`;
    expect(parseMergerItem(text, ctx)).toMatchObject({ amended: true, pricePerShare: 35 });
  });

  it("reads a raise stated with no earlier price (Surgery Partners $25.00)", () => {
    const text = `${head}Amendment to Agreement and Plan of Merger
On November 8, 2026, Brightline Software, Inc., a Delaware corporation (the "Company"), entered into Amendment No. 1 to Agreement and Plan of Merger (the "Amendment") with Spyglass Topco, LLC ("Parent") and Spyglass Merger Subsidiary, Inc. ("Merger Subsidiary"), which amends the previously announced Agreement and Plan of Merger, dated October 23, 2026, pursuant to which Merger Subsidiary will merge with and into the Company.
Merger Consideration
The Amendment increases the merger consideration to be paid by Parent for each share of the Company Common Stock (other than the Rollover Shares) to $25.00 per share in cash and further provides for monthly ticking fees.
Item 9.01 Financial Statements and Exhibits.`;
    expect(parseMergerItem(text, ctx)).toMatchObject({ kind: "update", amended: true, pricePerShare: 25 });
  });

  it("reads a cut set out as lettered old and new terms, the CVR left aside (Lisata $5.00 -> $4.00)", () => {
    const text = `${head}On May 29, 2026, Brightline Software, Inc. (the "Company") and Kuva Labs Inc., a Delaware corporation ("Parent"), together with Kuva Acquisition Corp. ("Purchaser"), entered into an amendment (the "Amendment") to the previously announced Agreement and Plan of Merger, dated as of March 6, 2026. Pursuant to the Amendment, the Company, Parent and Purchaser agreed to amend the offer price per share of common stock, par value $0.001 per share (the "Common Shares"), of the Company under the Original Merger Agreement from (A) (i) $5.00 per Common Share, net to the seller in cash, without interest, but subject to any applicable withholding of taxes plus (ii) one (1) non-tradeable contingent value right (each, a "CVR") which represents the contractual right to receive a contingent cash payment of $1.00 per CVR, subject to achievement of a specified milestone, to (B) (i) $4.00 per Common Share, net to the seller in cash, without interest, but subject to any applicable withholding of taxes plus (ii) one non-tradeable contingent value right which represents the contractual right to receive two contingent cash payments of up to an aggregate of $3.00 per CVR.
Item 9.01 Financial Statements and Exhibits.`;
    expect(reducedPrice(text)).toBe(4);
    expect(raisedPrice(text)).toBeNull();
  });

  it("reads a price per Common Share (FBL Financial $56.00, then $61.00)", () => {
    const signing = `${head}On January 11, 2021, Brightline Software, Inc., an Iowa corporation (the "Company"), entered into an Agreement and Plan of Merger (the "Merger Agreement") with Harvest Mutual Insurance Company ("Parent") and Harvest Merger Sub, Inc. ("Merger Sub"). Merger Sub will merge with and into the Company. Each outstanding Common Share of the Company will be converted into the right to receive $56.00 per Common Share in cash, without interest (the "Merger Consideration").
Item 9.01 Financial Statements and Exhibits.`;
    expect(parseMergerItem(signing, ctx)?.pricePerShare).toBe(56);
  });

  it("marks a price moved by a formula it doesn't total, past a cross-reference to Item 8.01 (Black Knight)", () => {
    const text = `${head}On March 7, 2023, Brightline Software, Inc., a Delaware corporation ("Brightline"), entered into Amendment No. 1 (the "Amendment") to the previously announced Agreement and Plan of Merger, dated as of May 4, 2022, with Keystone Exchange, Inc., a Delaware corporation ("Keystone"), and Sand Merger Sub Corporation ("Sub"). Sub will merge with and into Brightline (the "Merger"). The Amendment was entered into in connection with the Divestiture Agreement, as described in Item 8.01 of this Current Report on Form 8-K.
Pursuant to the Amendment, Brightline, Keystone and Sub have agreed to reduce the per share merger consideration to be paid by Keystone such that each share of common stock of Brightline will be converted into, at the election of the holder thereof, the right to receive an amount in cash equal to the sum of (x) $68.00 plus (y) the product of 0.0682 multiplied by the Average Keystone Stock Price.
Item 8.01 Other Events.
Item 9.01 Financial Statements and Exhibits.`;
    expect(parseMergerItem(text, ctx)).toMatchObject({ amended: true, pricePerShare: null, priceChanged: true });
  });

  it("reads a total changed from one amount to another, never a cash leg as the price (Vista Outdoor)", () => {
    const text = `${head}As previously disclosed, on October 15, 2023, Brightline Software, Inc. (the "Company") entered into an Agreement and Plan of Merger (the "Merger Agreement") with Trailhead Group a.s. ("Parent") and Trailhead Merger Sub Inc. ("Merger Sub"), pursuant to which Merger Sub will merge with and into the Company. Each share would be converted into the right to receive (a) one share of common stock of Spinco and (b) $12.90 in cash (the "Cash Consideration").
On May 27, 2024, the Parties entered into the first amendment to the Merger Agreement (the "First Amendment"). The First Amendment:
1. increases the Base Purchase Price from $1,910,000,000 to $1,960,000,000;
2. increases the Cash Consideration from $12.90 to $16.00 in cash per share of Company Common Stock.
Item 9.01 Financial Statements and Exhibits.`;
    const p = parseMergerItem(text, ctx);
    expect(p).toMatchObject({ amended: true, pricePerShare: null, valueChange: { from: 1_910_000_000, to: 1_960_000_000 } });
    expect(p?.priceChanged).toBeUndefined();
  });

  it("finds no sale of the company in its own new holding company buying another (Endo's inversion with Paladin)", () => {
    const text = `${head}Arrangement Agreement
On November 5, 2013, Brightline Software, Inc., a Delaware corporation ("Brightline"), entered into an Arrangement Agreement (the "Arrangement Agreement"), among Brightline, Sportsfield Limited, a company incorporated in Ireland ("New Brightline"), RDS Merger Sub, LLC, a Delaware limited liability company and a wholly owned subsidiary of New Brightline ("Merger Sub"), and Maple Labs Inc., a corporation incorporated under the laws of Canada ("Maple"). Under the terms of the Arrangement Agreement, (a) New Brightline will acquire Maple pursuant to a plan of arrangement under Canadian law and (b) Merger Sub will merge with and into Brightline, with Brightline as the surviving corporation in the merger. At the effective time of the Merger, each share of Brightline common stock will be converted into the right to receive one New Brightline ordinary share.
Item 9.01 Financial Statements and Exhibits.`;
    expect(parseMergerItem(text, ctx)).toBeNull();
  });
});

describe("parseReleaseDoc: an 8-K's own text found by a release search", () => {
  it("is read as the 8-K, not as a release headed 'Item 1.01' (Black Knight's 425 on selling Optimal Blue)", () => {
    const text = `FORM 8-K
If an emerging growth company, indicate by check mark if the registrant has elected not to use the extended transition period for complying with any new or revised financial accounting standards provided pursuant to Section 13(a) of the Exchange Act. ☐

Item 1.01 Entry into a Material Definitive Agreement.

As previously announced, on May 4, 2022, Black Knight, Inc. (NYSE: BKI), a Delaware corporation ("Black Knight"), entered into an Agreement and Plan of Merger (the "Merger Agreement") with Intercontinental Exchange, Inc., a Delaware corporation ("ICE"), and Sand Merger Sub Corporation ("Sub"). Sub will merge with and into Black Knight (the "Merger"). On July 14, 2023, at the request of ICE, Black Knight entered into an Equity Purchase Agreement with Project Badger Holdco Inc. ("Purchaser"), a subsidiary of Constellation Software Inc. (TSX: CSU) ("Constellation"), under which Purchaser will purchase Black Knight's Optimal Blue business division from Black Knight for $700 million in cash.
Item 9.01 Financial Statements and Exhibits.
Exhibit 99.1
Intercontinental Exchange and Black Knight Announce Agreement
to Sell Black Knight's Optimal Blue Business to Constellation Software Inc.
ATLANTA & NEW YORK, July 17, 2023 - (BUSINESS WIRE)- Intercontinental Exchange, Inc. (NYSE: ICE) and Black Knight, Inc. (NYSE: BKI) today announced that, in connection with their previously announced merger agreement for ICE's acquisition of Black Knight, they have agreed to sell Black Knight's Optimal Blue business to a subsidiary of Constellation Software Inc. (TSX: CSU).
Under terms of the divestiture agreement, Constellation will acquire Black Knight's Optimal Blue business for $700 million.`;
    const ctx = { filerName: "Black Knight, Inc.", filerTickers: ["BKI"] };
    expect(parsePressRelease(text, ctx)?.acquirer.name).toMatch(/Constellation/);
    const p = parseReleaseDoc(text, ctx);
    expect(p?.acquirer.name).not.toMatch(/Constellation/);
    expect(p?.headline).toMatch(/8-K Item 1\.01/);
  });
});
