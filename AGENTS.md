# AGENTS.md

Notater for den som jobber videre med Skrivestafett, enten det er et menneske eller en kodeagent. Hvordan appen fungerer står i [README.md](README.md).

## Status (4. desember 2026)

- **Produksjon:** https://skrivestafett-one.vercel.app (Vercel-prosjekt `skrivestafett` i teamet `akademiet`, region `fra1`).
- **Database:** egen Neon-database `skrivestafett-db` (Free, Frankfurt), koblet til prosjektet for Production, Preview og Development. `DATABASE_URL` blir satt av integrasjonen.
- **Satt opp:** `SESSION_SECRET` (tilfeldig, for Production og Preview).
- **Mangler:** `TEACHER_PASSWORD`, se oppfølgingspunktet under. Til det er satt, svarer `/api/health` med `"ok": false`, og ingen kan logge inn som lærer.
- `main` krever pull request. Vercel deployer produksjon automatisk når noe blir merget til `main`.

## Oppfølging: sett lærerpassordet (eieren av repoet)

Lærerpassordet skal velges og settes av eieren av Vercel-prosjektet. Det er derfor ikke satt.

1. Sett passordet for Production. Kommandoen spør om verdien, så passordet havner ikke i terminalhistorikken:
   ```bash
   npx vercel env add TEACHER_PASSWORD production --sensitive --scope akademiet
   ```
   Eller i Vercel: **skrivestafett → Settings → Environment Variables → Add**, `TEACHER_PASSWORD`, miljø **Production**.
2. Deploy på nytt, siden miljøvariabler bare gjelder nye deploys: **Deployments → … → Redeploy** på den siste produksjonsdeployen, eller merge en PR til `main`.
3. Åpne https://skrivestafett-one.vercel.app/api/health og sjekk at den svarer `"ok": true` med `"problems": []`.
4. Kjør ende-til-ende-testen mot produksjon. Den lager en testøkt og sletter den etterpå:
   ```bash
   npm run loadtest -- --url https://skrivestafett-one.vercel.app --password <lærerpassord> --students 30 --rounds 4
   ```
5. Logg inn på `/teacher`, opprett en økt med noen testelever (🤖), og prøv som elev fra en mobil ved å skanne QR-koden.

Når dette er gjort, kan avsnittet fjernes og statusen over oppdateres.

## Greit å vite

- Lokalt: `npm install && npm start`. Det trengs ingen database, og lærerpassordet er `laerer`.
- Bruk Production-adressen med elever. Preview-adresser er låst bak Vercel-innlogging.
- Kjente begrensninger som ikke er løst: elever som kommer etter at økta har startet kommer ikke inn, og elever som faller ut får likevel tildelt tekster, så de tekstene får et tomt bidrag.
