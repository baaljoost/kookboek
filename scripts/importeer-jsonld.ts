// Zet recepten uit een JSON-LD-bestand (schema.org @graph) in de bibliotheek,
// met dezelfde verwerking als POST /api/admin/recepten (ingrediënten opgesplitst
// en aan producten gekoppeld, stappen, tags). Bedoeld voor het bestand
// nimbalyst-local/plans/indonesische_rijsttafel_recepten.jsonld.
//
//   npx tsx scripts/importeer-jsonld.ts                 toont wat er zou komen; geen database
//   npx tsx scripts/importeer-jsonld.ts --db            leest de database (proefrun), schrijft niets
//   npx tsx scripts/importeer-jsonld.ts --db --uitvoeren --host=<host>   schrijft
//
// De recepten krijgen een createdAt/updatedAt vlak vóór het oudste bestaande
// recept, zodat ze onderaan "Meest recent" staan (ze hebben geen foto).

import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Categorie } from "@prisma/client";
import { parseVoorFormulier, type FormulierIngredient } from "../lib/ingredientParser";
import { verwerkIngredienten } from "../lib/ingredientInvoer";
import { bouwProductIndex, laadProductIndex, type ProductIndex } from "../lib/productKoppeling";
import { maakSlug } from "../lib/slug";
import { draai, magSchrijven, optie, verbind, vlag, type Database } from "./ingredienten/gedeeld";

const STANDAARD_BESTAND = join(process.cwd(), "nimbalyst-local", "plans", "indonesische_rijsttafel_recepten.jsonld");
const TAG = "rijsttafel";

// Categorieën per titel: het bestand heeft er geen, en alles is vegan (nooit VLEES).
const CATEGORIEEN: Record<string, Categorie> = {
  "Babi pangang": "GROENTEN",
  "Gemengde salade met kokossdressing": "SALADE",
  "Atjar tjampoer": "GROENTEN",
  "Sambal koreng kentang": "GROENTEN",
  "Seroendeng": "SNACKS",
  "Rendang": "CURRY",
  "Lemper": "SNACKS",
  "Frikadel jagung": "SNACKS",
  "Sayur lodeh": "CURRY",
  "Klepon": "DESSERT",
  "Smoor terong dan tomat": "GROENTEN",
  "Nasi kuning": "RIJST_EN_GRANEN",
  "Vegan eitjes": "OVERIG",
};

// Regels die de parser niet goed leest. Sleutel = de regel uit het bestand.
// `null` = de regel vervalt (de inhoud staat dan al in een andere regel).
const VOETNOOT_KETANRIJST =
  "eventueel ook te maken met sushirijst en is ook te vinden als Thai glutinous rice of kleefrijst";
const CORRECTIES: Record<string, Omit<FormulierIngredient, "oorspronkelijkeTekst"> | null> = {
  "100 ml + 250 ml kokosmelk": { hoeveelheid: "350", eenheid: "ml", naam: "kokosmelk", notitie: "" },
  "500 gram ketanrijst*": { hoeveelheid: "500", eenheid: "g", naam: "ketanrijst", notitie: VOETNOOT_KETANRIJST },
  "*eventueel ook te maken met sushirijst en is ook te vinden als Thai glutinous rice of kleefrijst": null,
  "1 duimlengte verse gember": { hoeveelheid: "1", eenheid: "", naam: "verse gember", notitie: "duimlengte" },
  "¼ theelepel kala namak (zwart zout) 2x": {
    hoeveelheid: "1/4",
    eenheid: "tl",
    naam: "kala namak (zwart zout)",
    notitie: "2x",
  },
};

interface JsonLdStap {
  "@type"?: string;
  text?: string;
}
interface JsonLdRecept {
  "@type"?: string;
  name?: string;
  recipeIngredient?: string[];
  recipeInstructions?: (string | JsonLdStap)[];
  recipeYield?: string | number | string[];
  totalTime?: string;
}

interface Voorbereid {
  titel: string;
  slug: string;
  categorie: Categorie;
  porties: number | null;
  bereidingstijd: number | null;
  ingredienten: FormulierIngredient[];
  stappen: string[];
}

// Zelfde regels als app/api/admin/importeer/route.ts.
function parseIsoDuration(iso: string): number | null {
  const m = iso.match(/PT(?:(\d+)H)?(?:(\d+)M)?/);
  if (!m) return null;
  return parseInt(m[1] ?? "0") * 60 + parseInt(m[2] ?? "0") || null;
}

function parsePorties(waarde: JsonLdRecept["recipeYield"]): number | null {
  if (!waarde) return null;
  const tekst = Array.isArray(waarde) ? waarde[0] : String(waarde);
  const m = tekst.match(/\d+/);
  return m ? parseInt(m[0]) : null;
}

function leesRecepten(pad: string): JsonLdRecept[] {
  const data = JSON.parse(readFileSync(pad, "utf8"));
  const lijst: JsonLdRecept[] = Array.isArray(data) ? data : data["@graph"] ?? [data];
  return lijst.filter((r) => r["@type"] === "Recipe");
}

function maakIngredienten(regels: string[]): FormulierIngredient[] {
  const uit: FormulierIngredient[] = [];
  for (const regel of regels) {
    if (regel in CORRECTIES) {
      const correctie = CORRECTIES[regel];
      if (correctie) uit.push({ ...correctie, oorspronkelijkeTekst: regel });
      continue;
    }
    uit.push(parseVoorFormulier(regel));
  }
  return uit;
}

function bereidVoor(r: JsonLdRecept): Voorbereid {
  const titel = (r.name ?? "").trim();
  if (!titel) throw new Error("Recept zonder naam in het bestand.");
  const categorie = CATEGORIEEN[titel];
  if (!categorie) throw new Error(`Geen categorie afgesproken voor "${titel}".`);
  const stappen = (r.recipeInstructions ?? [])
    .map((s) => (typeof s === "string" ? s : s.text ?? "").trim())
    .filter(Boolean);
  if (stappen.length === 0) throw new Error(`"${titel}" heeft geen bereidingsstappen.`);
  return {
    titel,
    slug: maakSlug(titel),
    categorie,
    porties: parsePorties(r.recipeYield),
    bereidingstijd: r.totalTime ? parseIsoDuration(r.totalTime) : null,
    ingredienten: maakIngredienten(r.recipeIngredient ?? []),
    stappen,
  };
}

function toon(v: Voorbereid, index: ProductIndex<number>, datum: Date | null) {
  const verwerkt = verwerkIngredienten(v.ingredienten, index);
  const gekoppeld = verwerkt.filter((i) => i.productId != null).length;
  console.log(
    `\n## ${v.titel}  [${v.categorie}]  slug=${v.slug}  porties=${v.porties ?? "-"}  tijd=${v.bereidingstijd ?? "-"} min` +
      `  stappen=${v.stappen.length}  ingrediënten=${verwerkt.length}  gekoppeld=${gekoppeld}` +
      (datum ? `  datum=${datum.toISOString()}` : "")
  );
  for (const i of verwerkt) {
    const maat = [i.hoeveelheid ?? "", i.eenheid ?? ""].join(" ").trim() || "—";
    console.log(`   ${maat.padEnd(10)} ${i.naam}${i.notitie ? `, ${i.notitie}` : ""}${i.productId == null ? "   (geen product)" : ""}`);
  }
}

async function metDatabase(db: Database, recepten: Voorbereid[]) {
  const schrijven = magSchrijven(db);
  const { prisma } = db;

  // Leesacties: oudste datum, bestaande slugs, productindex.
  const oudste = await prisma.recept.aggregate({ _min: { createdAt: true, updatedAt: true }, _count: { _all: true } });
  const bestaandeSlugs = new Set(
    (await prisma.recept.findMany({ select: { slug: true } })).map((r) => r.slug)
  );
  const index = await laadProductIndex(prisma);

  const kandidaten = [oudste._min.createdAt, oudste._min.updatedAt].filter((d): d is Date => d != null);
  const oudsteDatum = kandidaten.length ? new Date(Math.min(...kandidaten.map((d) => d.getTime()))) : new Date();
  // Een dag vóór het oudste recept; elk volgend recept een minuut eerder, zodat de
  // volgorde van het bestand behouden blijft (eerste recept staat het hoogst).
  const basis = oudste._count._all ? new Date(oudsteDatum.getTime() - 24 * 60 * 60 * 1000) : oudsteDatum;

  console.log(`\nBestaande recepten: ${oudste._count._all}; oudste datum: ${oudsteDatum.toISOString()}`);
  console.log(`Nieuwe recepten krijgen datums vanaf ${basis.toISOString()} (steeds een minuut eerder).`);

  const aanTeMaken: { recept: Voorbereid; datum: Date }[] = [];
  recepten.forEach((recept, i) => {
    const datum = new Date(basis.getTime() - i * 60 * 1000);
    if (bestaandeSlugs.has(recept.slug)) {
      console.log(`\n⏭  Overgeslagen, slug bestaat al: ${recept.slug}`);
      return;
    }
    toon(recept, index, datum);
    aanTeMaken.push({ recept, datum });
  });

  console.log(`\n${aanTeMaken.length} van ${recepten.length} recepten komen erbij.`);
  if (!schrijven) {
    console.log("Proefrun: er is niets geschreven. Voeg --uitvoeren --host=<host> toe om te schrijven.");
    return;
  }

  const tag = await prisma.tag.upsert({ where: { naam: TAG }, update: {}, create: { naam: TAG } });
  const gemaakt: string[] = [];
  try {
    for (const { recept, datum } of aanTeMaken) {
      await prisma.recept.create({
        data: {
          titel: recept.titel,
          slug: recept.slug,
          categorie: recept.categorie,
          porties: recept.porties,
          bereidingstijd: recept.bereidingstijd,
          beoordeling: null,
          herkomstNaam: null,
          herkomstUrl: null,
          ingebrachtDoor: null,
          benodigdheden: [],
          createdAt: datum,
          updatedAt: datum,
          ingredienten: { create: verwerkIngredienten(recept.ingredienten, index) },
          stappen: { create: recept.stappen.map((tekst, i) => ({ volgorde: i, tekst })) },
          tags: { create: [{ tagId: tag.id }] },
        },
      });
      gemaakt.push(recept.slug);
      console.log(`✓ ${recept.titel}`);
    }
  } catch (fout) {
    console.error(`\nFout na ${gemaakt.length} recepten. Al aangemaakt: ${gemaakt.join(", ") || "(geen)"}`);
    throw fout;
  }
  console.log(`\nKlaar: ${gemaakt.length} recepten aangemaakt.`);
}

const bestand = optie("bestand") ?? STANDAARD_BESTAND;
const recepten = leesRecepten(bestand).map(bereidVoor);

const slugs = recepten.map((r) => r.slug);
if (new Set(slugs).size !== slugs.length) throw new Error("Dubbele titels in het bestand.");

if (!vlag("db")) {
  console.log(`${recepten.length} recepten gelezen uit ${bestand}. Geen database gebruikt.`);
  const leeg: ProductIndex<number> = bouwProductIndex<number>([]);
  recepten.forEach((r) => toon(r, leeg, null));
} else {
  const db = verbind();
  draai(() => metDatabase(db, recepten), db);
}
