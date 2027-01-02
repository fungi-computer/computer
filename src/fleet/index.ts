/** Host-neutral fleet contracts. Host policy is supplied as grants, never imported. */
export { checkComputerGrant, type ComputerAdmission } from "./admission.js";
export { createFleetBacking } from "./backing.js";
export {
  computerActionSchema,
  computerProvenanceSchema,
  computerGrantSchema,
  computerStateSchema,
  computerStateForReader,
  computerStateReadQuery,
  computerFactSchema,
  computerBackendViewSchema,
  localBackendAttachSchema,
  localBackendDetachSchema,
  localBackendDetachRequestSchema,
  ComputerBackingError,
  type ComputerAction,
  type ComputerProvenance,
  type ComputerGrant,
  type ComputerRuntimeState,
  type ComputerFact,
  type ComputerBackendView,
  type ComputerBackendsProjection,
  type ComputerBackingChange,
  type LocalBackendAttachInput,
  type LocalBackendDetachInput,
} from "./wire.js";
export { ComputerRuntimeUsage } from "./runtime-usage.js";
export {
  ComputerStartDisconnectedError,
  ComputerStartCancelledError,
  ComputerSaveFailedError,
  type ComputerStopAgreement,
  type ComputerStopRequest,
} from "./lifecycle.js";
export {
  OnBoxVmHostUnregisteredError,
  OnBoxVmUnreachableError,
} from "../on-box-vm.js";
export { ComputerLosesFilesError } from "../unsaved-files.js";
export { unpaidEndReason } from "../runtime-recovery.js";
export { computerKeepAwake } from "./keep-awake.js";
export {
  computerUsageIntervalSchema,
  type ComputerUsageInterval,
} from "./wire.js";
export { createFleetInventory } from "./inventory.js";
export {
  ComputerInventoryError,
  computerCreateRequestSchema,
  computerPageSchema,
  type ComputerCreateRequest,
  type ComputerPage,
  type FleetActor,
  type FleetComputer,
} from "./inventory-wire.js";
export { createFleetSlots } from "./slots.js";
export {
  FleetLifecycle,
  FleetGrantRefused,
  type FleetLifecyclePorts,
  type FleetLifecycleFact,
  saveAndStopSchema,
  type SaveAndStopInput,
  type SaveAndStopResult,
  type PlannedStopCause,
} from "./lifecycle.js";
export { answerHostSaveStop, answerHostTrustEnding } from "./host-save-stop.js";
export { createFleetComputers } from "./computers.js";
export {
  computerCreateEnvironmentSchema,
  ComputerEnvironmentError,
  ComputerInitializationError,
  type ComputerCreateEnvironment,
  type ComputerInitializationResult,
} from "../create-environment.js";

export { onBoxVmExitEventSchema, type OnBoxVmExitEvent } from "../on-box-vm.js";
