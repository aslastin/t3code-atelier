import type { EnvironmentId } from "@t3tools/contracts";
import { createContext } from "react";

/** Atelier fork: whose link icon rules a link uses; links outside a thread use the primary's. */
export const LinkIconEnvironmentContext = createContext<EnvironmentId | null>(null);
