// roster-pi: axon loads this file. From the roster repo's pi/ folder; axon's package copies the folder in,
// pinned to a roster commit. lib/ holds copies of roster's hooks/core.ts, hall-core.ts and hall-types.ts.
import { Type } from "typebox";
import { createRosterPi } from "./roster-pi.ts";
import type { Pi, TypeBuilder } from "./roster-pi.ts";

export default function (pi: unknown) {
	createRosterPi(pi as Pi, Type as unknown as TypeBuilder);
}
