#!/usr/bin/env node
// `vp run i18n:generate` in an app whose catalogs hold fork strings: see atelier-i18n-catalogs.ts.
import { generateAtelierCatalogs } from "./atelier-i18n-catalogs.ts";

process.exitCode = generateAtelierCatalogs(process.cwd());
