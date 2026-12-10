# Meeting Assistant (prototype)

A phone-only meeting notes app that runs entirely in the browser. Nothing is uploaded: audio, transcript, slides and tasks stay in the phone's storage (IndexedDB).

- Records the meeting (16 kHz PCM), keeps the screen awake.
- Snap photos of the slide on screen while recording; each photo is timestamped.
- Import the deck (PDF with thumbnails, PPTX as text).
- Transcribes on-device with Whisper (transformers.js), rough speaker detection with tap-to-rename.
- Links transcript lines to slides (photos, slide stepper, spoken cues such as "next slide" / "slide 7", text matching).
- Tasks by copy/paste: copy a prompt, paste into Claude, paste the JSON reply back. Each task shows its slide and jumps to that moment in the recording.

Static files only, no build step. Serve the folder over https (for example GitHub Pages) and add it to the home screen.

Third-party code in `vendor/`: transformers.js (Apache-2.0), pdf.js (Apache-2.0), JSZip (MIT). Speech models are downloaded from Hugging Face on first use and cached.
