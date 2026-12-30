# I-ADOPT Variable Description Service

[![Technology readiness level 8](https://img.shields.io/badge/TRL-8-blue)](https://ec.europa.eu/research/participants/data/ref/h2020/wp/2014_2015/annexes/h2020-wp1415-annex-g-trl_en.pdf)
[![CI](https://github.com/ArvinRastegar/iadopt-variable-description-service/actions/workflows/ci.yml/badge.svg?branch=dev)](https://github.com/ArvinRastegar/iadopt-variable-description-service/actions/workflows/ci.yml?query=branch%3Adev)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue)](#licence-and-credits)
[![Try it: live service](https://img.shields.io/badge/try_it-live_service-brightgreen)](https://iadopt.apps.bst2.paas.psnc.pl/)
[![Built on the I-ADOPT framework](https://img.shields.io/badge/built_on-I--ADOPT-blue)](https://w3id.org/iadopt/)
[![Publishes nanopublications](https://img.shields.io/badge/publishes-nanopublications-blue)](https://nanopub.net/)

[![Funded by the European Union: FAIR2Adapt](https://img.shields.io/badge/funded_by_the_European_Union-FAIR2Adapt-003399)](https://cordis.europa.eu/project/id/101188256)
[![Funded by the European Union: CDIF4EOSC](https://img.shields.io/badge/funded_by_the_European_Union-CDIF4EOSC-003399)](https://cordis.europa.eu/project/id/101292473)
[![Seed funding: NFDI4Earth](https://img.shields.io/badge/seed_funding-NFDI4Earth-blue)](https://nfdi4earth.de/2participate/incubator-lab)

Describe what you measured in one sentence and get back a structured description that other systems can read.

![The review workspace](docs/images/workspace.jpg)

Scientific data is hard to reuse when nobody knows exactly what a column means. With this service you write a plain sentence about a measured variable. A language model splits it into the parts of the [I-ADOPT framework](https://w3id.org/iadopt/) and links the parts to controlled vocabularies. You check the result, correct it, and export or publish it.

The service is built by the GO FAIR Foundation and the Karlsruhe Institute of Technology (KIT). Technical lead and main developer: Arvin Rastegar.

[Manual](docs/manual.md) · [How it is evaluated](docs/evaluation.md) · [Experiments](https://github.com/ArvinRastegar/i-adopt-llm-based-service)

## Example

You write:

> Daily mean mass concentration of dissolved oxygen in sea water at 10 m depth

You get the parts:

| Part | Value |
|---|---|
| Property | mass concentration |
| Object of interest | oxygen |
| Matrix | sea water |
| Statistical modifier | mean |
| Constraints | daily, dissolved, at 10 m depth |

## What it does

- Splits a sentence into its parts with a language model and shows the answer while it is written
- Checks the answer against a schema and shows you what is wrong with it
- Links the parts to controlled vocabularies, where the model chooses from a list of real entries
- Shows the result as a diagram you can edit, with a list of the parts and a text editor
- Says whether the variable is already in the [I-ADOPT catalogue](https://github.com/mabablue/catalogue): the same definition, or up to three similar variables with their diagrams, which you can open in the workspace
- Exports SVG, PNG and Turtle, and publishes signed nanopublications with your ORCID iD
- Has accounts with roles, an audit log and a research export

## How it works

```mermaid
flowchart LR
  s["Your sentence"] --> e["The 25 most similar<br/>reference examples"]
  s --> m["Matrix hint: is there<br/>a matrix, and which kind?"]
  e --> p["Prompt"]
  m --> p
  p --> a["Three answers from<br/>the language model"]
  a --> k["Keep the answer that<br/>agrees most with the others"]
  k --> c["Check the parts and<br/>link them to vocabularies"]
  c --> r["Your review"]
  r --> x["Export or publish"]
```

Before the model writes, the service looks up the 25 reference variables whose definitions are closest to yours and shows them, with their expert answers, as examples. A short first question decides whether the variable has a matrix, the medium the measured thing is in, such as sea water, and adds that hint to the prompt. The model then answers three times at once, and the service keeps the answer that agrees most with the other two. In the [evaluation lab](https://github.com/ArvinRastegar/i-adopt-llm-based-service#best-pipeline-so-far) this scored 0.694, against 0.590 with one fixed set of examples.

Model answers are drafts. A person always has the last word.

## Built with

Python, FastAPI, SQLite, React, TypeScript, Docker and GitHub Actions. More than 900 automated tests run in CI, and before a release the service is scored on 102 reference cases, each without its own answer among the examples.

## Monitoring

The live service runs on an OpenShift cluster at PSNC (Poznań Supercomputing and Networking Center), and [Gatus](https://github.com/TwiN/gatus) watches it from inside the same cluster. Every minute it checks that the site loads, that its certificate does not expire within a week and that the backend is ready. Every one to five minutes it checks the outside services the backend depends on: PSNC's model API, the fallback model and embedding model on OpenRouter, ORCID, the nanopub registry and the nanopub query service. The backend also pushes two results only it can see: whether PSNC gave a run a usable answer, and whether runs finish. When a check fails, and again when it passes, Gatus posts to the team's chat. Admins see the same checks on the admin page.

The configuration is in [`deploy/openshift/monitoring`](deploy/openshift/monitoring) and is applied with `oc apply -k deploy/openshift/monitoring`. The chat address and the push token come from the cluster's secrets, not from these files. To push to a Gatus of your own, set `MONITOR_URL` and `MONITOR_TOKEN` in `.env`; left empty, nothing is pushed.

## Run it locally

You need Docker with Compose.

```bash
git clone https://github.com/ArvinRastegar/iadopt-variable-description-service.git
cd iadopt-variable-description-service
cp .env.example .env
```

Then fill in `.env`; the comments in it say what each setting is for. Without a model key, opening, editing and exporting Turtle still work; only decomposing does not.

```bash
docker compose up --build
```

Open http://localhost:5173 and sign in as `admin` with the password you put in `.env`. The API description is at http://localhost:5173/api/docs after you sign in.

## Tests

```bash
cd backend && python -m pip install -r requirements-dev.txt && python -m pytest tests
```

```bash
cd frontend && pnpm install --frozen-lockfile && pnpm test:unit --run && pnpm build
```

## Licence and credits

[MIT](LICENSE), except for the parts of `frontend/` that come from the [I-ADOPT Visualizer](https://github.com/SirkoS/iadopt-vis) by Sirko Schindler and the parts of `backend/data/measured/` that come from the [I-ADOPT Corpus](https://doi.org/10.5281/zenodo.18101358) and the [I-ADOPT Patterns](https://github.com/mabablue/I-ADOPT-patterns-playground), which are under CC BY 4.0. See [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md). Contributors and thanks are listed on the service's start page.
