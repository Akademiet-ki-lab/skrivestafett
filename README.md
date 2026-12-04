# Skrivestafett

Elevene starter hver sin tekst og fortsetter deretter på tilfeldig tildelte tekster fra klassekameratene. Læreren styrer rundene fra en lærerkonsoll.

- **Frontend:** vanlig HTML/CSS/JS i `public/` (norsk, engelsk, spansk, fransk, tysk).
- **API:** én Vercel-funksjon, `api/index.js` → `lib/app.js`.
- **Lagring:** Postgres. Neon på Vercel, og innebygd Postgres (PGlite) lokalt, så ingen database trengs under utvikling.
- **Oppdateringer:** polling hver 2.5–3.5 sekund med versjonsnummer (billig når ingenting har endret seg).
- **Elever:** klassekode + fornavn, uten konto. **Lærer:** ett delt passord.

## Kjør lokalt

```
npm install
npm start
```

- Lærer: http://localhost:3000/teacher, passord `laerer` (bare lokalt, kan endres med `TEACHER_PASSWORD`).
- Elever: `http://<maskinens-IP>:3000`, som vises i terminalen.
- Lokal database ligger i `data/pglite/`. Slett mappen for å nullstille. Sett `PGLITE_DIR=memory://` for en database i minnet.

## Drift på Vercel med Neon

### 1. Legg koden i Git

Mappen `skrivestafett` er klar til å pushes. Enten legger du innholdet i roten av repoet, eller du lar det ligge i en undermappe og setter **Root Directory** til `skrivestafett` i Vercel.

```
git init && git add . && git commit -m "Skrivestafett"
git remote add origin <url-til-repoet>
git push -u origin main
```

### 2. Opprett prosjektet i Vercel

1. **Add New → Project**, og velg repoet. Framework Preset: **Other** (`vercel.json` setter resten).
2. Legg til databasen: **Storage → Create Database → Neon** (Marketplace).
   - Velg region **Frankfurt (eu-central-1)**, i samme region som funksjonene (`fra1`).
   - Koble den til prosjektet for **Production og Preview**. Det setter `DATABASE_URL` (pooled).
3. Legg til miljøvariabler (**Settings → Environment Variables**):

| Variabel | Verdi | Påkrevd |
|---|---|---|
| `TEACHER_PASSWORD` | lærerpassordet | ja |
| `SESSION_SECRET` | lang tilfeldig streng (`openssl rand -hex 32`) | anbefalt |
| `RETENTION_DAYS` | dager før gamle økter slettes (standard 30) | nei |

4. **Deploy.** Tabellene opprettes automatisk ved første forespørsel.
5. Åpne `https://<prosjekt>.vercel.app/api/health`. Den svarer `"ok": true` når alt er på plass, og ellers står det i `problems` hva som mangler (database, lærerpassord). Åpne deretter `/teacher`.
   - Hvis Neon ble koblet til med et prefiks (f.eks. `STORAGE_DATABASE_URL`), finner appen den selv. `dbEnvVar` viser hvilken variabel som brukes.
   - Husk at miljøvariabler bare gjelder nye deploys. Endrer du dem, må du deploye på nytt (**Deployments → Redeploy**).
   - Test med elever på **Production-adressen**. Preview-adresser er låst bak Vercel-innlogging, så elevene får en innloggingsside i stedet for appen.

### 3. Test med mange brukere

Belastningstesten simulerer en hel klasse (innlogging, polling, skriving med autolagring, levering) og lærerens styring av alle rundene. Til slutt kontrollerer den spillereglene.

```
# 60 simulerte elever, 5 bidrag per tekst
npm run loadtest -- --url https://<prosjekt>.vercel.app --password <lærerpassord> --students 60 --rounds 5

# 20 simulerte klienter + 40 testelever fra lærerkonsollen
npm run loadtest -- --url https://<prosjekt>.vercel.app --password <lærerpassord> --students 20 --bots 40
```

Rapporten viser antall forespørsler, feil og responstider (p50/p95/p99/maks) per endepunkt. Testøkta slettes etterpå, med mindre du bruker `--keep`.

- Preview-miljøer er beskyttet av Vercel Authentication. Bruk **Protection Bypass for Automation** og send hemmeligheten med `--bypass <hemmelighet>`, eller test mot Production.
- Neon kan sove når den ikke er i bruk (scale-to-zero), og første forespørsel kan da ta et sekund eller to. Åpne `/api/health` rett før en time, eller slå av scale-to-zero i Neon.

### Testelever i lærerkonsollen

I lobbyen kan læreren legge til opptil 120 testelever (🤖). De fyller ut sine bidrag automatisk i hver runde, så hele flyten, moderering og lesevisning kan prøves alene.

## Personvern og drift

- Elevenes fornavn og tekster lagres hos Vercel og Neon. Velg EU-regioner, og avklar databehandleravtale og DPIA med skolen.
- Det finnes ingen planlagte jobber. Når en lærer oppretter en ny økt, slettes økter eldre enn `RETENTION_DAYS` (standard 30 dager) automatisk. Det betyr at gamle data blir liggende til neste økt opprettes. Slett økter manuelt i lærerkonsollen hvis de skal bort tidligere.
- Mislykkede innloggingsforsøk begrenses per IP-adresse (lærerpassord: 10 per minutt, ukjent klassekode: 30 per minutt). Vellykkede innlogginger telles ikke, så en hel klasse bak samme nettverk går fint.
- Lærerinnloggingen gir en signert, HttpOnly informasjonskapsel som varer i 12 timer.
- Vercel Hobby er begrenset til ikke-kommersiell bruk. Sjekk vilkårene for skolebruk, og bruk helst Pro med forbruksgrense.

## Slik fungerer spillet

1. Læreren oppretter en økt (tema, 3–5 bidrag per tekst, tid per runde) og deler adressen og koden.
2. Elevene logger inn med kode og fornavn. Antall elever må være minst like stort som antall bidrag per tekst.
3. Læreren starter økten. Alle skriver første avsnitt i sin egen tekst.
4. Runden låses når tiden går ut eller når læreren trykker **Avslutt runden**. Mellom rundene kan læreren skjule eller redigere bidrag.
5. **Start neste runde** gir alle en tilfeldig tekst de ikke har skrevet i før, og aldri sin egen.
6. Etter siste runde åpnes lesevisningen. Læreren velger om forfatternavn vises, og kan laste ned tekstene.

Elevens tekst lagres automatisk. Ved tidsfrist brukes det som er skrevet, også uten at eleven har trykket **Lever**. Elever som mister forbindelsen eller laster siden på nytt, fortsetter der de var. To elever med samme fornavn må skille seg, for eksempel «Emma K.».

Lærersiden viser en QR-kode og en lenke med koden ferdig utfylt. Lokalt viser den maskinens adresse på nettverket i stedet for `localhost`.

En elev kan bare fortsette fra den enheten og nettleseren de logget inn med. Bytter eleven enhet (tomt batteri, annen nettleser), trykker læreren **↻** ved navnet. Da kan eleven logge inn igjen med samme navn, og den gamle enheten mister tilgangen. Uten dette kunne hvem som helst med koden ta over en klassekamerats tekst.

Skjuler eller retter læreren et bidrag mens en runde pågår, ser elevene endringen med en gang.

## Filer

```
api/index.js        Vercel-funksjon (inngangspunkt)
lib/app.js          API: innlogging, elever, lærerhandlinger
lib/db.js           Postgres (Neon / PGlite) og tabeller
lib/game.js         Tilfeldig tildeling og testelever
public/             Frontend
public/vendor/      qrcode-generator (MIT, Kazuhiko Arase) for QR-koden
scripts/loadtest.js Belastningstest og ende-til-ende-kontroll
scripts/migrate.js  Oppretter tabeller manuelt (valgfritt)
dev-server.js       Lokal server
vercel.json         Region og rewrite til API-funksjonen
```
