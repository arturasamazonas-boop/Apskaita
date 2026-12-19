# Paskyros: prisijungimas el. pašto kodu ir kelios įmonės

Įjungiama aplinkos kintamuoju `ACCOUNTS=true`. Kol jis neįjungtas, programa veikia kaip iki šiol.

## Kaip tai veikia

- **Registracija ir prisijungimas – tas pats žingsnis.** Žmogus įveda el. pašto adresą ir gauna laišką su 6 skaitmenų kodu. Įvedus kodą jis prisijungęs; jei adresas naujas, paskyra sukuriama. Slaptažodžių nėra.
- **Kodas** galioja 10 minučių ir tinka vieną kartą. Po 5 neteisingų bandymų jis nebegalioja. Naują kodą galima gauti po 60 s; vienam adresui – iki 6 kodų per valandą, iš vieno tinklo adreso – iki 30. Duomenų bazėje saugoma tik kodo maiša.
- **Liekama prisijungus.** Sesija galioja 365 dienas (`ACCOUNT_SESSION_DAYS`, daugiausia 365) ir prasitęsia, kol ja naudojamasi. „Atsijungti“ ją nutraukia.
- **Įmonės.** Prisijungęs žmogus gali susikurti kelias įmones. Kiekviena įmonė turi atskirą duomenų bazę ir adresą `/c/<pavadinimas>/`. Įmonės programa paleidžiama ją atidarius ir sustabdoma po 20 min. be naudojimo (jei nėra laukiančių užduočių).
- **Numatytoji įmonė.** Prisijungus iš karto atsidaro numatytoji įmonė. Kol žmogus nepasirinko kitos, tai pagrindinė (`main`) įmonė, jei jis jos narys, kitu atveju – pirmoji jo įmonė. Keičiama įmonių sąraše paspaudus ☆ prie įmonės.
- **Perėjimas tarp įmonių.** Programos viršuje – išskleidžiamas sąrašas su įmonių pavadinimais: pasirinkus atsidaro ta įmonė, tas pats skyrius. Sąrašo apačioje „Tvarkyti įmones…“ atidaro įmonių sąrašą: nauja įmonė, numatytoji, o prie kiekvienos įmonės „Nariai ir nustatymai“ (pavadinimas, nariai, archyvavimas).
- **Demonstracinė įmonė.** Viena iš buvusių aplinkų (`ACCOUNT_DEMO`, numatyta `test`) atvira visiems: neprisijungus – nuoroda prisijungimo lange, prisijungus – atskira eilutė „Demonstracinė įmonė“ išskleidžiamo sąrašo apačioje (ne tarp savų įmonių) ir mygtukas įmonių puslapyje. Visi joje dirba kaip vienas bendras naudotojas (buhalterio teisės): galima žiūrėti ir įvesti duomenis, o ką įveda vienas, mato visi. Įmonės nustatymų ir naudotojų joje keisti negalima. Išjungiama `ACCOUNT_DEMO=` (tuščia reikšmė).
- **Nariai.** Įmonės administratorius kviečia žmones el. paštu ir parenka teises: administratorius, buhalteris arba tik peržiūra. Jei žmogus jau turi paskyrą, įmonę mato iš karto; jei ne – ji atsiranda pirmą kartą prisijungus tuo adresu. Įmonėje turi likti bent vienas administratorius.
- **Ribos.** Vienas žmogus gali sukurti iki 20 įmonių (`ACCOUNT_MAX_COMPANIES`), iš viso – iki 30 (`ACCOUNT_MAX_COMPANIES_TOTAL`). Nemokamame Neon plane (0,5 GB) tuščia įmonė užima apie 10–15 MB.

## AI jungtis

Prisijungęs žmogus gali prijungti Claude ar kitą AI asistentą, kuris jo vardu įkelia išrašus ir sąskaitas į reikiamą įmonę: žr. [MCP.md](MCP.md).

## Iki šiol buvusios aplinkos

Įjungus paskyras atvira prieiga be slaptažodžio nebeveikia, o buvusios aplinkos tampa įmonėmis. Kam jos priklauso, nurodo `ACCOUNT_ENVIRONMENTS`:

```
ACCOUNT_ENVIRONMENTS=main=jonas@imone.lt,ieva=ieva@imone.lt|jonas@imone.lt,sonata=sonata@imone.lt
```

- `main` – pagrindinė duomenų bazė (tikri duomenys), `ieva`, `sonata` – testinės aplinkos. `test` (demonstraciniai duomenys) priskirti nereikia: ji atvira visiems, žr. „Demonstracinė įmonė“.
- Kelis adresus vienai aplinkai skiria `|`. Visi nurodyti žmonės tampa tos įmonės administratoriais; kitus jie pasikviečia patys.
- Nenurodyta aplinka lieka nepasiekiama, kol jos neįrašysite. Duomenys nekeičiami.
- Seni adresai `/ieva/`, `/sonata/`, `/test/` nukreipiami į atitinkamą įmonę.
- `SWAP_MAIN_WITH` ir `OPEN_ACCESS` su paskyromis nebenaudojami.

## Įjungimas Render

1. **Resend** (laiškams su kodais):
   1. Prisiregistruokite https://resend.com.
   2. **Domains → Add Domain**: įrašykite savo domeną (pvz. `htt.lt` arba subdomeną `pastas.htt.lt`). Resend parodys DNS įrašus (MX, TXT/SPF, DKIM).
   3. Tuos įrašus pridėkite domeno DNS valdyme (IV.lt: DirectAdmin → DNS Management) ir Resend lange spauskite **Verify**. Būsena turi tapti *Verified*.
   4. **API Keys → Create API Key** (teisės *Sending access*). Nukopijuokite raktą (`re_…`) – jis rodomas tik vieną kartą.
2. **Render** → paslauga `apskaita` → **Environment** → pridėkite:

   | Kintamasis | Reikšmė |
   |---|---|
   | `EMAIL_PROVIDER` | `resend` |
   | `EMAIL_API_KEY` | raktas iš Resend |
   | `EMAIL_FROM` | `Apskaita <apskaita@jusu-domenas.lt>` (adresas patvirtintame domene) |
   | `ACCOUNT_ENVIRONMENTS` | kam priklauso buvusios aplinkos (žr. aukščiau) |
   | `ACCOUNTS` | `true` |

3. **Save, rebuild, and deploy.** Po paleidimo svetainės pradžioje bus prisijungimo langas.

Jei `ACCOUNTS=true`, bet laiškų siuntimas nenustatytas, prisijungti nepavyks: kodo prašymas atsakys, kad siuntimas nenustatytas. Grįžti atgal – `ACCOUNTS=false`.

## Duomenys

- Paskyros, sesijos, įmonių sąrašas, narystės ir kvietimai laikomi atskiroje duomenų bazėje `<pagrindinė>_accounts` (arba `ACCOUNTS_DATABASE_URL`). Schema – `migrations-accounts/`.
- Naujos įmonės duomenų bazė – `<pagrindinė>_c<nr>`. Jai taikomos tos pačios migracijos kaip ir visoms.
- Įmonės programa pasitiki paskyrų sluoksniu: kas prisijungęs ir kokios jo teisės toje įmonėje. Žmogus atkartojamas įmonės `users` lentelėje, nes įrašai rodo į vietinį naudotoją; įmonės viduje slaptažodžiai ir naudotojų kūrimas išjungti.
- Archyvuota įmonė dingsta iš sąrašų; jos duomenų bazė lieka.

## Testai

`test/41-accounts.test.mjs` ir `node test-browser/accounts.mjs` (žr. [TESTING.md](TESTING.md)).
