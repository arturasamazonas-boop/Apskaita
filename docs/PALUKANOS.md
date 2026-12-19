# Vieša palūkanų skaičiuoklė (`/palukanos`)

Atskiras nuo apskaitos programos puslapis visiems: be prisijungimo, be įmonės, be duomenų bazės.

## Ką daro

- **Sutartis (nebūtina).** Įkėlus paskolos sutartį (PDF su tekstu arba DOCX) atpažįstama paskolos suma ir valiuta, metinė palūkanų norma, dienų skaičiavimo bazė, sutarties data ir numeris, grąžinimo terminas, numatyta išmokėjimo diena, paskolos davėjas ir gavėjas. Iš sutarties paimta reikšmė pažymima žvaigždute ★ (ir geltonu lauku), kol žmogus jos nepataiso; sutarties vietos, iš kurių paimta, surašytos viename suskleistame sąraše po failo pavadinimu. Valiuta imama iš paskolos sumos (EUR, USD, GBP, PLN, CHF, SEK, NOK, DKK, CZK; ir žodžiais – „JAV dolerių“, „zlotų“).
- **Ranka.** Tą patį galima suvesti be sutarties.
- **Pinigų judėjimas.** Gavimai (išmokėjimai) dalimis, grąžinimai, normos pakeitimai nuo datos, palūkanų mokėjimai. Palūkanos skaičiuojamos nuo pinigų gavimo dienos. Jei sutartyje išmokėjimo diena nenurodyta, į pirmą gavimą įrašoma sutarties data – be žvaigždutės ir be geltono lauko, nes ji numanoma, ne perskaityta (tai parašoma po eilute) – žmogus ją pakeičia, jei pinigai gauti kitą dieną.
- **Kas paslėpta.** Dienų skaičiavimo bazė ir grąžinimo dienos įskaičiavimas – po „Papildomi nustatymai“; privatumo paaiškinimas – po „Plačiau“; skaičiavimo formulė – po „Kaip skaičiuojama“. Šalys, sutarties numeris ir data matomi iš karto.
- **Rezultatas.** Priskaičiuota, sumokėta ir likusi mokėti suma, negrąžinta paskolos dalis, lentelė pagal laikotarpius ir Excel ataskaita su formulėmis (ta pati kaip programoje).

Skaitymo taisyklės, skaičiavimas ir Excel ataskaita yra tie patys programos moduliai (`src/loans/contract-parser.mjs`, `interest.mjs`, `interest-report.xlsx.mjs`) – jie pateikiami naršyklei tokie, kokie yra. Dirbtinis intelektas nenaudojamas.

## Sutartis nepalieka naršyklės

Tai užtikrina ne pažadas, o naršyklė:

- Puslapis ir visi jo failai pateikiami su taisykle `Content-Security-Policy: default-src 'none'; connect-src 'none'; form-action 'none'; …`. Su ja naršyklė atmeta bet kokį puslapio bandymą užmegzti ryšį (`fetch`, `XMLHttpRequest`, `WebSocket`, `sendBeacon`), pateikti formą ar įkelti ką nors iš kitos svetainės.
- Atsidaręs puslapis pats pabando kreiptis į savo serverį ir parodo, kad naršyklė tai užblokavo. Jei apsauga kada nors neįsijungtų, žmogus matytų įspėjimą nekelti sutarties.
- PDF skaitytuvas įkeliamas iš karto, todėl atsidarius puslapiui galima išjungti internetą: sutartis bus perskaityta, palūkanos suskaičiuotos ir Excel sukurtas.
- Serveris šiam puslapiui tik atiduoda fiksuotą failų sąrašą; `POST` ir kitos užklausos atmetamos (405). Slapukai nenustatomi, nieko neįrašoma nei serveryje, nei naršyklėje (`localStorage`, `IndexedDB` nenaudojami) – uždarius kortelę duomenų nelieka.
- Analitikos, išorinių šriftų, paveikslėlių ar scenarijų nėra.

## Ko neskaito

- Skenuotų sutarčių (PDF be teksto sluoksnio) ir nuotraukų – žmogui pasakoma suvesti ranka.
- Seno `.doc` formato ir slaptažodžiu apsaugotų PDF.
- Kintamos normos (EURIBOR + marža): įrašoma marža ir įspėjama pridėti bazinę normą bei jos pokyčius.

## Failai

| Kas | Kur |
|---|---|
| Atidavimas ir saugumo taisyklė | `src/tools/palukanos.mjs` (įjungta `src/server.mjs`) |
| Puslapis | `public/palukanos.html`, `public/css/palukanos.css`, `public/js/palukanos/app.mjs` |
| PDF ir DOCX teksto skaitymas naršyklėje | `public/js/palukanos/read.mjs` (pdf.js, JSZip) |
| Bibliotekos | `pdfjs-dist`, `exceljs`, `jszip` – atiduodamos iš `node_modules`, ne iš išorės |

## Testai

- `test/43-palukanos.test.mjs` – saugumo taisyklė, failų sąrašas, atmetamos užklausos.
- `node test-browser/palukanos.mjs [aplankas]` – naršyklėje: visi siuntimo būdai užblokuoti, skaičiavimas, DOCX ir PDF skaitymas bei Excel atsijungus nuo tinklo, po įkėlimo – nė vienos užklausos.

## Kopija adresu htt.lt/palukanos (IV.lt talpinimas)

Skaičiuoklė – vien statiniai failai, todėl ta pati veikia ir ne programos serveryje.

- `node tools/build-palukanos.mjs [aplankas]` surenka ją iš to paties failų sąrašo, kurį programa atiduoda adresu `/palukanos` (`src/tools/palukanos.mjs`), ir prideda `.htaccess`.
- Saugumo taisyklė („nieko nesiųsti“) įrašoma du kartus: kaip antraštė `.htaccess` faile ir pačiame puslapyje (`<meta>`), todėl galioja ir ten, kur talpinimas `.htaccess` antraščių nesiunčia.
- Įkėlimas – GitHub veiksmas „Skaičiuoklė į htt.lt/palukanos“ (`.github/workflows/palukanos-htt-lt.yml`, `tools/deploy-palukanos.sh`): ranka (`check` – tik parodo katalogą, `deploy`, galima „tik parodyti“) ir automatiškai, kai `main` šakoje pasikeičia skaičiuoklės failai. Įkeliama tik į `<svetainės katalogas>/palukanos`; kiti svetainės failai neliečiami, serveryje nieko netrinama.
- Prisijungimas: repozitorijos paslaptis `FTP` (`ftp://vartotojas:slaptažodis@serveris`) arba `FTP_HOST`, `FTP_USER`, `FTP_PASSWORD`; kintamasis `FTP_DIR` – htt.lt svetainės katalogas FTP paskyroje (numatytas `/domains/htt.lt/public_html`). Kol paslapties nėra, veiksmas tik įspėja ir nieko nekelia.
- Testas: `test/45-palukanos-static.test.mjs`.
