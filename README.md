# PDF knippen & anonimiseren

Een eenvoudige app voor in de browser. Je kunt er pagina's mee uit een PDF knippen en informatie **echt** mee weglakken. De app werkt volledig offline: alles gebeurt op je eigen computer en er wordt niets geüpload.

**Online gebruiken:** https://www.tomkooij.nl/PDFedit/

**Offline gebruiken:** download [`PDFedit.html`](PDFedit.html) (een los bestand van ongeveer 2 MB) en open het met een dubbelklik in Chrome, Edge of Firefox. Je hebt geen installatie en geen internet nodig.

## Functies

- **PDF openen:** sleep een PDF in het venster of klik op *PDF openen…*. Beveiligde PDF's vragen om het wachtwoord.
- **Twee weergaven:**
  - **Overzicht:** alle pagina's als miniaturen.
  - **Bladeren:** grote pagina's onder elkaar.
    - Kies *1 pagina* of *2 pagina's* (beeldvullend), of *Breedte*.
    - Zoomen doe je met + en −, met Ctrl+scroll of met de toetsen + en −.
    - Bladeren gaat met ←/→ of door te scrollen. Met Home/End spring je naar het begin of eind, en je kunt ook een paginanummer intypen.
    - ⛶ (of F) zet volledig scherm aan. Esc gaat terug naar het overzicht.
- **Knippen:** selecteer pagina's en klik op *Download selectie* voor een nieuwe PDF met alleen die pagina's.
  - In het overzicht klik je op een pagina, in de bladermodus op het paginanummer erboven. Shift-klik selecteert een reeks.
  - Je kunt ook een reeks typen, zoals `1-3, 7, 9-`.
- **Weglakken:** trek in de bladermodus vlakken over tekst of plaatjes. In het overzicht open je een pagina groot met een dubbelklik of met ✎.
  - Met × verwijder je een vlak, met *vlakken wissen* leeg je een hele pagina en met Ctrl+Z maak je iets ongedaan.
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
- **Grote scans:** pagina's worden maximaal 2 tegelijk gerenderd, alleen als ze (bijna) in beeld zijn. Na elke pagina wordt het geheugen van de scan vrijgegeven, en in de bladermodus worden pagina's die ver uit beeld zijn weer opgeruimd.

## Licentie

[MIT](LICENSE). Gebruikte bibliotheken:
- [pdf.js](https://github.com/mozilla/pdf.js) (Apache-2.0)
- [pdf-lib](https://github.com/Hopding/pdf-lib) (MIT)

Zie de map `vendor/` voor hun licenties.
