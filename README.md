<h1 align="center">AFKClass</h1>

<p align="center">
  <a href="https://github.com/CatStack-pixe/AFKClass/releases"><img src="https://img.shields.io/github/downloads/CatStack-pixe/AFKClass/total?style=flat-square&amp;label=downloads" alt="Downloads"></a>
  <a href="https://github.com/CatStack-pixe/AFKClass/releases/latest"><img src="https://img.shields.io/github/v/release/CatStack-pixe/AFKClass?display_name=tag&amp;style=flat-square&amp;label=latest%20release" alt="Latest release"></a>
  <a href="https://github.com/CatStack-pixe/AFKClass/actions/workflows/checks.yml"><img src="https://img.shields.io/github/actions/workflow/status/CatStack-pixe/AFKClass/checks.yml?branch=main&amp;style=flat-square&amp;label=build" alt="Build"></a>
</p>

AFKClass is a Chrome and Edge extension for Chaoxing course pages. It continues video and audio tasks, navigates chapters, and offers optional local AI and OCR assistance for in-video quizzes. Current version **v0.3.38**.

**[Download the latest release](https://github.com/CatStack-pixe/AFKClass/releases/latest)** · [All releases](https://github.com/CatStack-pixe/AFKClass/releases) · [Configuration](docs/configuration.md) · [Changelog](docs/changelog.md) · [Local bridge](docs/bridge.md) · [Third-party notices](THIRD_PARTY_NOTICES.md)

## Features

- Continue identified video and audio tasks in course order and recover from ordinary pauses, stalls, and slow loads.
- Distinguish actual media completion from delayed platform receipts without changing platform progress or completion markers.
- Pause or disable in-video quiz assistance. Chapter quizzes and assignments remain manual.
- Use an optional local Python service for video text extraction and answer assistance.
- Manage isolated Edge profiles from the Windows instance menu.

## Installation

1. Download `AFKClass-0.3.38.zip` and `AFKClass-0.3.38.sha256.json` from [Releases](https://github.com/CatStack-pixe/AFKClass/releases/latest).
2. Extract the ZIP. In Chrome or Edge, enable Developer mode on the extensions page, choose **Load unpacked**, and select the folder containing `manifest.json`.
3. To install from source, clone or download this repository and select its `extension/` folder.
4. After updating, reload the extension and refresh the course tab.

## Local bridge

Basic playback works without the bridge. AI and OCR features require the optional local Python service. See the [bridge guide](docs/bridge.md) for setup.

## Windows instances

Run `instances.bat` to start, stop, or inspect isolated Edge instances. See the [instance guide](docs/instances.md) for command-line options and environment requirements.

## Build

Tests require Python 3.12+ and Node.js 24.

```sh
python -m pip install -r requirements-dev.txt
python scripts/test.py
python scripts/package_extension.py
```

The packager creates the extension ZIP and a SHA-256 JSON report, then verifies the public file list and file hashes.

## Attribution

The upstream source and license status of the playback core are documented in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
