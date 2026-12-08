# PDF knippen & anonimiseren

Een eenvoudige app voor in de browser. Je kunt er pagina's mee uit een PDF knippen en informatie **echt** mee weglakken. De app werkt volledig offline: alles gebeurt op je eigen computer en er wordt niets geüpload.

**Online gebruiken:** https://tomkooij.github.io/PDFedit/

**Offline gebruiken:** download [`PDFedit.html`](PDFedit.html) (een los bestand van ongeveer 2 MB) en open het met een dubbelklik in Chrome, Edge of Firefox. Je hebt geen installatie en geen internet nodig.

## Functies

- **PDF openen:** sleep een PDF in het venster of klik op *PDF openen…*. Beveiligde PDF's vragen om het wachtwoord.
- **Knippen:** klik op pagina's om ze te selecteren (Shift-klik voor een reeks) of typ een reeks zoals `1-3, 7, 9-`. Met *Download selectie* krijg je een nieuwe PDF met alleen die pagina's.
- **Weglakken:** dubbelklik op een pagina of klik op ✎ en trek vlakken over tekst of plaatjes.
  - Met × verwijder je een vlak, met Ctrl+Z maak je iets ongedaan en met ←/→ blader je tussen pagina's.
  - Je kunt kiezen voor zwarte of witte vlakken, en voor een kwaliteit van 150, 200 of 300 dpi.
- Weglakkingen worden bij **elke** download toegepast, dus ook bij *Download selectie*.

## Hoe het weglakken werkt

Veel programma's leggen alleen een zwart vlak óver de tekst. De tekst zit dan nog in het bestand en is te kopiëren. Deze app doet het anders:

1. Een pagina met vlakken wordt gerenderd naar een afbeelding.
2. De vlakken worden in de pixels van die afbeelding geverfd.
3. In de nieuwe PDF komt **alleen die afbeelding**. De oorspronkelijke tekst, lettertypen en plaatjes van die pagina gaan niet mee.

Pagina's zonder vlakken worden ongewijzigd overgenomen, met selecteerbare tekst en dezelfde kwaliteit. De metadata van het document (titel, auteur, producer) wordt leeggemaakt.

Let wel op het volgende:
- Op weggelakte pagina's is de tekst daarna niet meer te selecteren of te doorzoeken.
- Op pagina's die je **niet** weglakt blijft alle informatie staan, ook verborgen tekst.
- Controleer het resultaat altijd voordat je het deelt.

## Ontwikkelen

```
src/            broncode (index.html, app.js, app.css)
vendor/         pdf.js 3.11.174 en pdf-lib 1.17.1, met hun licenties
build.js        voegt alles samen tot PDFedit.html
PDFedit.html    de gebouwde app (één zelfstandig bestand)
index.html      startpagina voor GitHub Pages, verwijst door naar PDFedit.html
test/           voorbeeld-PDF om mee te testen
```

Na een wijziging in `src/` bouw je de app opnieuw (hiervoor heb je Node.js nodig):

```
node build.js
```

Om lokaal te testen kun je `PDFedit.html` direct openen of een webserver starten, bijvoorbeeld `python -m http.server`.

Een paar technische keuzes:
- **PDF-worker:** de worker van pdf.js zit als tekst in de pagina en wordt via een Blob-URL gestart. Daardoor werkt de app ook vanaf `file://`.
- **Grote scans:** voor grote scan-PDF's worden de miniaturen één voor één gerenderd (maximaal 2 tegelijk). Na elke pagina wordt het geheugen vrijgegeven.

## Licentie

[MIT](LICENSE). Gebruikte bibliotheken:
- [pdf.js](https://github.com/mozilla/pdf.js) (Apache-2.0)
- [pdf-lib](https://github.com/Hopding/pdf-lib) (MIT)

Zie de map `vendor/` voor hun licenties.
