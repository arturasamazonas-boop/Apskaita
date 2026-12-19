# AI jungtis (MCP): darbas su Apskaita iš pokalbio su Claude

Jungtis leidžia AI asistentui (Claude ir kitiems, kurie palaiko Model Context Protocol) jūsų vardu dirbti su jūsų įmonėmis: įkelti banko išrašus, kurti sąskaitų juodraščius, atsakyti apie įmonių duomenis. Veikia tik su paskyromis (`ACCOUNTS=true`, žr. [ACCOUNTS.md](ACCOUNTS.md)).

## Kaip prijungti

1. Apskaitoje: **Jūsų įmonės → AI jungtis** – nukopijuokite jungties adresą (`https://<jūsų adresas>/mcp`).
2. Claude: **Settings → Connectors → Add custom connector** – įklijuokite adresą, **Connect**.
3. Atsidarys Apskaitos langas: prisijunkite savo el. paštu (6 skaitmenų kodas) ir spauskite **Leisti**.

Slaptažodžių ar raktų niekur vesti nereikia. Jungtį bet kada nutrauksite ten pat: **AI jungtis → Atjungti**.

## Ką asistentas gali

Per jungtį galima vesti visą įmonės apskaitą neatidarant programos lango: sukelti dokumentus, užbaigti ir patvirtinti juodraščius, sudengti banką, registruoti įrašus didžiojoje knygoje ir pasitikrinti rezultatą.

**Dokumentų sukėlimas** (į didžiąją knygą nerašo)

| Įrankis | Ką daro |
|---|---|
| `list_companies` | Jūsų įmonės su rekvizitais: pavadinimas, įmonės kodas, PVM kodas, banko sąskaitos (IBAN), jūsų teisės |
| `create_company` | Sukuria naują įmonę su rekvizitais ir banko sąskaita – tik jums aiškiai sutikus pokalbyje |
| `company_overview` | Įmonės apžvalgos rodikliai už laikotarpį |
| `import_bank_statement` | Įkelia banko išrašą: failo tekstą (camt.053, MT940, CSV) arba asistento nuskaitytas eilutes su likučiais ir laikotarpiu |
| `request_file_upload` | Duoda vienkartinį adresą originaliam failui (išrašui ar sąskaitai) nusiųsti – programa jį nuskaito pati ir saugo kaip originalą (naujas dėžutės įrašas) |
| `add_bank_account` | Užregistruoja įmonės banko sąskaitą (tik administratorius) |
| `list_bank_transactions` | Banko operacijos ir jų sudengimo būsena |
| `create_invoice_draft` | Sukuria pirkimo arba pardavimo sąskaitos juodraštį iš nuskaitytų duomenų |
| `list_inbox` | Dokumentų dėžutė: kas laukia peržiūros |
| `search` | Paieška įmonėje |

**Juodraščiai ir originalai** (į didžiąją knygą nerašo)

| Įrankis | Ką daro |
|---|---|
| `list_accounts` | Įmonės sąskaitų planas: kodas, pavadinimas, tipas, paskirtis programoje. Sąskaitos renkamos tik iš jo |
| `get_draft` | Vienas juodraštis su visomis eilutėmis, sumomis, įrašu, kurį sukurtų patvirtinimas, ir klaidomis, kurios trukdo patvirtinti |
| `update_draft` | Keičia juodraštį: kontrahento kodą ir PVM kodą, datą, numerį, eilutes, kiekvienos eilutės sąskaitą ir PVM traktavimą; patvirtina įspėjimus, kuriems reikia patvirtinimo |
| `delete_draft` | Pašalina nereikalingą juodraštį iš dėžutės (failai ir istorija lieka archyve) |
| `attach_file_to_document` | Prisega originalų failą prie jau esamo juodraščio ar dokumento – naujas dėžutės įrašas neatsiranda |

**Didžioji knyga** – šie aštuoni įrankiai į ją **rašo**; tai parašyta ir kiekvieno jų aprašyme

| Įrankis | Ką daro | Kaip atšaukti |
|---|---|---|
| `approve_draft` | Patvirtina juodraštį taip pat, kaip mygtukas „Patvirtinti“: sąskaita patenka į registrą ir į didžiąją knygą. Jei liko klaidų – nepatvirtina ir grąžina jų sąrašą | `undo_invoice_approval` |
| `post_journal_entry` | Laisvas įrašas: data, aprašymas, debeto ir kredito eilutės (sąskaita, suma, pasirinktinai kontrahentas). Nesubalansuotas įrašas atmetamas | `reverse_journal_entry` |
| `reconcile_bank_transaction` | Sudengia banko operaciją: su patvirtinta sąskaita (viena ar keliomis), tiesiai į sąskaitą be dokumento (banko mokestis, kapitalo įnašas, paskola), kaip avansą ar pervedimą tarp savų sąskaitų | `undo_bank_reconciliation` |
| `apply_advance` | Pritaiko anksčiau užregistruotą avansą vėliau gautai ar išrašytai sąskaitai (tiek, kiek telpa, arba nurodytą sumą) | koregavimo įrašu |
| `close_year` | Metų uždarymas programos būdu: `close` – 5 ir 6 klasės sąskaitos uždaromos gruodžio 31 d. įrašu, `transfer` – rezultatas perkeliamas į nepaskirstytąjį pelną sausio 1 d. | `reverse_journal_entry` |
| `undo_invoice_approval` | Pirkimo sąskaita išimama iš registro ir grįžta į dėžutę kaip juodraštis; programoje išrašyta pardavimo sąskaita anuliuojama (numeris lieka) | – |
| `reverse_journal_entry` | Storno: veidrodinis įrašas, abu lieka žurnale | – |
| `undo_bank_reconciliation` | Banko įrašas atšaukiamas storno įrašu, operacija grįžta į nesudengtas, sąskaita vėl neapmokėta | – |

**Peržiūra**

| Įrankis | Ką daro |
|---|---|
| `list_open_invoices` | Neapmokėtos sąskaitos su likučiais – su kuo sudengti mokėjimą |
| `get_bank_transaction` | Viena banko operacija: programos pasiūlymas, o jei sudengta – kaip įrašyta |
| `list_advances` | Dar nepritaikyti avansai ir permokos su likučiais |
| `year_end_status` | Metų uždarymo būsena: rezultatas, dar neuždarytos sąskaitos, ar rezultatas perkeltas |
| `list_journal_entries` | Žurnalo įrašai su eilutėmis, šaltiniu, kas įvedė ir ar atšauktas |
| `trial_balance` | Bandomasis balansas už laikotarpį: pradinis likutis, apyvartos, galutinis likutis |

**Pradiniai likučiai.** Atskiros vietos programoje jiems nėra: jie įvedami rankiniu įrašu, kurio tipas „Pradiniai likučiai“. Per jungtį – `post_journal_entry` su `kind: "opening"`, data – paskutinė diena prieš pirmą programoje vedamą laikotarpį. Ataskaitos tokį įrašą rodo kaip pradinį likutį, ne kaip laikotarpio apyvartą.

**Pinigai, perėję per banką** (gautas įnašas, paskola, mokestis), registruojami sudengiant banko operaciją, ne laisvu įrašu – kitaip banko sąskaita būtų įrašyta du kartus.

## Kaip dokumentas patenka į teisingą įmonę

- **Banko išrašas** priskiriamas pagal jo paties IBAN: serveris suranda, kurioje jūsų įmonėje ta sąskaita užregistruota. Jei asistentas nurodo kitą įmonę, išrašas atmetamas. Jei sąskaita neužregistruota nė vienoje įmonėje, išrašas neįkeliamas – asistentas turi paklausti jūsų.
- **Sąskaita** priskiriama įmonei pagal įmonės kodą ar PVM kodą dokumente. Jei „kita šalis“ sutampa su pačia įmone, juodraštis atmetamas (dažniausias ženklas, kad pasirinkta ne ta įmonė ar ne tas registras).
- Kai neaišku, asistentui nurodyta klausti, o ne spėti.

## Taisyklės, kurios galioja jungčiai

- **Tos pačios kaip žmogui.** Kiekvienas įrankis kviečia tą patį programos API, kurį kviečia programos langas: tie patys patikrinimai, dublikatų paieška, subalansuoto įrašo reikalavimas. Atskiro kelio į didžiąją knygą jungtyje nėra.
- **Teisės – pagal jūsų vaidmenį įmonėje.** Kur esate „tik peržiūra“, asistentas tik skaito; tvirtinti ir registruoti gali buhalteris ir administratorius, banko sąskaitą pridėti – tik administratorius.
- **Užrakinti laikotarpiai galioja.** Užrakintame laikotarpyje nei patvirtinsi, nei sudengsi, nei atšauksi.
- **Viskas pažymėta.** Per jungtį padarytas įrašas žurnale („Žurnalas ir rankiniai įrašai“, stulpelis „Įvedė“) turi žymą „AI jungtis“, o audito žurnale veiksmo autorius rodomas kaip „AI jungtis (jūsų vardas)“. Duomenų bazėje tai `journal_entries.via = 'ai_connector'` ir `audit_log.actor = 'ai_connector'`.
- **Pakartotas kvietimas nieko nedubliuoja.** Patvirtinimas, sudengimas ir atšaukimai antrą kartą nieko neįrašo ir atsako „jau …“. Laisvas įrašas turi raktą: `request_id`, o jo nenurodžius – paties įrašo turinį; tas pats raktas antrą kartą įrašo nesukuria.
- **Kiekvienas atsakymas pasako, kas pasikeitė,** ir duoda nuorodą į tą vietą programoje.
- **Kiekvieną įrašą galima atšaukti** programos būdu (lentelė aukščiau), ir atšaukimas lieka matomas: storno įrašas žurnale arba pašalinti duomenys audito žurnale.

Ko atšaukti negalima: avanso pritaikymo ir sudengimo, kurio avansas jau pritaikytas sąskaitai (skirtumas įforminamas koregavimo įrašu), ir sąskaitos, kurios PVM deklaracija pažymėta kaip pateikta (pirma nuimama pateikimo žyma mokesčių kalendoriuje).

Sudengimo atšaukimas yra ir programoje: banko operacijos lange, prie patvirtintų paskirstymų – mygtukas „Atšaukti sudengimą“.

## Originalūs failai

Pokalbio langas failo baitų jungčiai neperduoda, todėl yra du keliai:

1. **Asistentas nuskaito dokumentą pats** ir perduoda duomenis (`import_bank_statement` su eilutėmis, `create_invoice_draft`). Veikia visur. Programoje lieka asistento nuskaitytos eilutės (išrašui – CSV failas su pažyma „nuskaityta asistento“), bet ne originalas; sąskaitos originalą asistentas prisega prie to paties juodraščio įrankiu `attach_file_to_document`.
2. **Asistentas nusiunčia patį failą** (`request_file_upload`): gauna vienkartinį 15 min. galiojantį adresą ir išsiunčia failą į jį. Programa failą nuskaito savo skaitytuvu ir saugo kaip originalą. Tam asistentas turi galėti vykdyti komandas ir pasiekti jūsų Apskaitos adresą: Claude nustatymuose (**Settings → Capabilities**, leidžiami domenai) pridėkite savo Apskaitos domeną.

3. **Originalas prie esamo dokumento** (`attach_file_to_document`): mažas failas (iki 3 MB) perduodamas iškart, didesniam duodamas toks pat vienkartinis adresas. Failas prisegamas prie nurodyto dokumento, juodraščio duomenys iš jo neperskaitomi ir nekeičiami. Tas pats failas antrą kartą nepridedamas. Užregistruotas dokumentas, kuris originalo dar neturi, jį gauti gali; jau turimas originalas nekeičiamas.

## Saugumas

- Prisijungimas – OAuth 2.1 su PKCE; asistento programa užsiregistruoja pati, o prieigą patvirtinate jūs, prisijungęs savo paskyra.
- Prieigos raktas galioja 1 val., atnaujinimo raktas – 90 d. ir keičiasi po kiekvieno panaudojimo; pasenusio rakto panaudojimas jungtį nutraukia. Duomenų bazėje saugomos tik raktų maišos.
- Jungties veiksmai (patvirtinimas, išrašo įkėlimas, juodraštis, atjungimas) rašomi į paskyrų žurnalą, o pakeitimai įmonėje – į įmonės audito žurnalą jūsų vardu.

## Nustatymai

- `PUBLIC_URL` (nebūtinas) – viešas programos adresas, pvz. `https://apskaita.htt.lt`. Be jo adresas imamas iš užklausos.

## Testai

`test/42-mcp.test.mjs` (prisijungimas, sukėlimo įrankiai), `test/44-mcp-ledger.test.mjs` (apskaitos įrankiai: visas kelias nuo juodraščio iki bandomojo balanso ir atgal), žingsnis „an AI assistant is connected“ faile `test-browser/accounts.mjs` ir `test-browser/connector.mjs` (žymos žurnale, sudengimo atšaukimas programoje).
