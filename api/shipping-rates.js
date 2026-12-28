

"use strict";

// Tariffe internazionali automatiche Luko Lab Custom.
// Importi espressi in centesimi: Europa 15 €, resto del mondo 28 €.

const EUROPE_RATE = 1500;
const WORLD_RATE = 2800;

// Codici ISO 3166-1 alpha-2 dei Paesi e territori.
// L'Italia è gestita separatamente dal checkout.
const COUNTRY_CODES = `
AD AE AF AG AI AL AM AO AQ AR AS AT AU AW AX AZ
BA BB BD BE BF BG BH BI BJ BL BM BN BO BQ BR BS BT BV BW BY BZ
CA CC CD CF CG CH CI CK CL CM CN CO CR CU CV CW CX CY CZ
DE DJ DK DM DO DZ
EC EE EG EH ER ES ET
FI FJ FK FM FO FR
GA GB GD GE GF GG GH GI GL GM GN GP GQ GR GS GT GU GW GY
HK HM HN HR HT HU
ID IE IL IM IN IO IQ IR IS IT JE JM JO JP
KE KG KH KI KM KN KP KR KW KY KZ
LA LB LC LI LK LR LS LT LU LV LY
MA MC MD ME MF MG MH MK ML MM MN MO MP MQ MR MS MT MU MV MW MX MY MZ
NA NC NE NF NG NI NL NO NP NR NU NZ
OM
PA PE PF PG PH PK PL PM PN PR PS PT PW PY
QA
RE RO RS RU RW
SA SB SC SD SE SG SH SI SJ SK SL SM SN SO SR SS ST SV SX SY SZ
TC TD TF TG TH TJ TK TL TM TN TO TR TT TV TW TZ
UA UG UM US UY UZ
VA VC VE VG VI VN VU
WF WS
YE YT
ZA ZM ZW
`.trim().split(/\s+/).filter(code => code !== "IT");

const EUROPE_CODES = new Set(`
AD AL AT AX BA BE BG BY CH CY CZ DE DK EE ES FI FO FR
GB GG GI GR HR HU IE IM IS IT JE LI LT LU LV MC MD ME
MK MT NL NO PL PT RO RS SE SI SJ SK SM UA VA XK
`.trim().split(/\s+/));

function getCountryName(code, displayNames) {
  const name = displayNames.of(code);

  if (!name || name === code) return null;

  return name;
}

module.exports = async function handler(req, res) {
  res.setHeader("Cache-Control", "public, s-maxage=3600, stale-while-revalidate=86400");
  res.setHeader("Access-Control-Allow-Methods", "GET");

  if (req.method !== "GET") {
    res.setHeader("Allow", "GET");
    return res.status(405).json({
      error: "Metodo non consentito"
    });
  }

  try {
    const displayNames = new Intl.DisplayNames(["it"], {
      type: "region"
    });

    const rates = COUNTRY_CODES
      .map(code => {
        const countryName = getCountryName(code, displayNames);

        if (!countryName) return null;

        const isEurope = EUROPE_CODES.has(code);

        return {
          country_code: code,
          country_name: countryName,
          region: isEurope ? "europe" : "world",
          amount_cents: isEurope ? EUROPE_RATE : WORLD_RATE
        };
      })
      .filter(Boolean)
      .sort((a, b) =>
        a.country_name.localeCompare(b.country_name, "it")
      );

    return res.status(200).json({
      rates,
      pricing: {
        europe: EUROPE_RATE,
        world: WORLD_RATE,
        currency: "EUR"
      }
    });

  } catch (error) {
    console.error("SHIPPING RATES ERROR:", error);

    return res.status(500).json({
      error: "Errore durante il caricamento delle tariffe"
    });
  }
};
