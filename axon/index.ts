// roster-axon: axon loads this file. From the roster repo's axon/ folder; axon's package copies the folder in,
// pinned to a roster commit. lib/ holds copies of roster's hooks/core.ts, hall-core.ts and hall-types.ts.
import { Type } from "typebox";
import { createRosterAxon } from "./roster-axon.ts";
import type { Pi, TypeBuilder } from "./roster-axon.ts";

export default function (pi: unknown) {
	createRosterAxon(pi as Pi, Type as unknown as TypeBuilder);
}
