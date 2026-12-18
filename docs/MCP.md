# AI jungtis (MCP): darbas su Apskaita iš pokalbio su Claude

Jungtis leidžia AI asistentui (Claude ir kitiems, kurie palaiko Model Context Protocol) jūsų vardu dirbti su jūsų įmonėmis: įkelti banko išrašus, kurti sąskaitų juodraščius, atsakyti apie įmonių duomenis. Veikia tik su paskyromis (`ACCOUNTS=true`, žr. [ACCOUNTS.md](ACCOUNTS.md)).

## Kaip prijungti

1. Apskaitoje: **Jūsų įmonės → AI jungtis** – nukopijuokite jungties adresą (`https://<jūsų adresas>/mcp`).
2. Claude: **Settings → Connectors → Add custom connector** – įklijuokite adresą, **Connect**.
3. Atsidarys Apskaitos langas: prisijunkite savo el. paštu (6 skaitmenų kodas) ir spauskite **Leisti**.

Slaptažodžių ar raktų niekur vesti nereikia. Jungtį bet kada nutrauksite ten pat: **AI jungtis → Atjungti**.

## Ką asistentas gali

| Įrankis | Ką daro |
|---|---|
| `list_companies` | Jūsų įmonės su rekvizitais: pavadinimas, įmonės kodas, PVM kodas, banko sąskaitos (IBAN), jūsų teisės |
| `create_company` | Sukuria naują įmonę su rekvizitais ir banko sąskaita – tik jums aiškiai sutikus pokalbyje |
| `company_overview` | Įmonės apžvalgos rodikliai už laikotarpį |
| `import_bank_statement` | Įkelia banko išrašą: failo tekstą (camt.053, MT940, CSV) arba asistento nuskaitytas eilutes su likučiais |
| `request_file_upload` | Duoda vienkartinį adresą originaliam failui (išrašui ar sąskaitai) nusiųsti – programa jį nuskaito pati ir saugo kaip originalą |
| `add_bank_account` | Užregistruoja įmonės banko sąskaitą (tik administratorius) |
| `list_bank_transactions` | Banko operacijos ir jų sudengimo būsena |
| `create_invoice_draft` | Sukuria pirkimo arba pardavimo sąskaitos juodraštį iš nuskaitytų duomenų |
| `list_inbox` | Dokumentų dėžutė: kas laukia peržiūros |
| `search` | Paieška įmonėje |

## Kaip dokumentas patenka į teisingą įmonę

- **Banko išrašas** priskiriamas pagal jo paties IBAN: serveris suranda, kurioje jūsų įmonėje ta sąskaita užregistruota. Jei asistentas nurodo kitą įmonę, išrašas atmetamas. Jei sąskaita neužregistruota nė vienoje įmonėje, išrašas neįkeliamas – asistentas turi paklausti jūsų.
- **Sąskaita** priskiriama įmonei pagal įmonės kodą ar PVM kodą dokumente. Jei „kita šalis“ sutampa su pačia įmone, juodraštis atmetamas (dažniausias ženklas, kad pasirinkta ne ta įmonė ar ne tas registras).
- Kai neaišku, asistentui nurodyta klausti, o ne spėti.

## Ko asistentas nedaro

- **Į didžiąją knygą nieko neįrašo.** Išrašo operacijos laukia sudengimo skiltyje „Bankas“, sąskaitos – peržiūros „Dokumentų dėžutėje“. Tvirtinate jūs, programoje.
- Turi **tik jūsų teises**: mato tik jūsų įmones; kur esate „tik peržiūra“, nieko įkelti negali.
- Kiekvienas veiksmas eina per tą patį programos API kaip ir paspaudimas programoje: tie patys patikrinimai, užrakinti laikotarpiai ir audito žurnalas.

## Originalūs failai

Pokalbio langas failo baitų jungčiai neperduoda, todėl yra du keliai:

1. **Asistentas nuskaito dokumentą pats** ir perduoda duomenis (`import_bank_statement` su eilutėmis, `create_invoice_draft`). Veikia visur. Programoje lieka asistento nuskaitytos eilutės (išrašui – CSV failas su pažyma „nuskaityta asistento“), bet ne originalas; sąskaitos originalą prireikus prisekite programoje.
2. **Asistentas nusiunčia patį failą** (`request_file_upload`): gauna vienkartinį 15 min. galiojantį adresą ir išsiunčia failą į jį. Programa failą nuskaito savo skaitytuvu ir saugo kaip originalą. Tam asistentas turi galėti vykdyti komandas ir pasiekti jūsų Apskaitos adresą: Claude nustatymuose (**Settings → Capabilities**, leidžiami domenai) pridėkite savo Apskaitos domeną.

## Saugumas

- Prisijungimas – OAuth 2.1 su PKCE; asistento programa užsiregistruoja pati, o prieigą patvirtinate jūs, prisijungęs savo paskyra.
- Prieigos raktas galioja 1 val., atnaujinimo raktas – 90 d. ir keičiasi po kiekvieno panaudojimo; pasenusio rakto panaudojimas jungtį nutraukia. Duomenų bazėje saugomos tik raktų maišos.
- Jungties veiksmai (patvirtinimas, išrašo įkėlimas, juodraštis, atjungimas) rašomi į paskyrų žurnalą, o pakeitimai įmonėje – į įmonės audito žurnalą jūsų vardu.

## Nustatymai

- `PUBLIC_URL` (nebūtinas) – viešas programos adresas, pvz. `https://apskaita.htt.lt`. Be jo adresas imamas iš užklausos.

## Testai

`test/42-mcp.test.mjs` ir žingsnis „an AI assistant is connected“ faile `test-browser/accounts.mjs`.
