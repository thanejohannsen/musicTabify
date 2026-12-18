---
title: musicTabify splitter
emoji: 🎸
colorFrom: indigo
colorTo: green
sdk: docker
app_port: 7860
pinned: false
---

Splits a short music clip into drums / bass / other / vocals with
[HTDemucs](https://github.com/facebookresearch/demucs) for
[musicTabify](https://thanejohannsen.github.io/musicTabify/), so phones don't have to run the model.

`POST /separate` with a multipart field `audio` (44.1 kHz WAV, up to 60 s). Returns JSON with the four stems as
base64 MP3s. `GET /` is a health check.

Deployed from `server/` in https://github.com/thanejohannsen/musicTabify by `.github/workflows/deploy-splitter.yml`.
