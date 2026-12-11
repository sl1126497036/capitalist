/** 库入口：只重导出 Model 与 kernel（导入不触发动作）；`api` / `service` / `adapter` 不在导出范围内，
 *  导入会执行 main 或注册 hook，只能经 bin 入口调用。看板页面由 `web/` 的构建产物经 HTTP 托管。 */
export * from "./kernel/Errors";
export type {DispatchStatus, DispatchStatusLike} from "./model/record/DispatchStatusModel";
export type {Group, GroupIndex, GroupRecordState} from "./model/record/GroupsModel";
export type {
  FoldItem, FoldIndexRow, FoldRecord, FoldRef, FoldResult, ListOpts, SearchHit
} from "./model/record/FoldModel";
export * from "./model/platform/AutowatchModel";
export * from "./model/message/BriefModel";
export * from "./model/policy/PolicyModel";
export * from "./model/rules/PolicyGateRules";
export * from "./model/policy/LeaseModel";
export * from "./model/rules/CustomPolicyRules";
export * from "./kernel/util/HttpUtils";
export * from "./model/policy/RootInitModel";
export * from "./kernel/util/JsonFileUtils";
export * from "./kernel/util/JwtUtils";
export * from "./model/record/LedgerModel";
export * from "./model/rules/LocalGuardRules";
export * from "./model/record/PathsModel";
export * from "./model/rules/PermissionRules";
export * from "./model/dispatch/PreemptModel";
export * from "./model/record/TaskStateModel";
export * from "./model/rules/SupervisorRowRules";
export * from "./model/record/SupervisorRecordModel";
export * from "./model/record/WorkersModel";
export * from "./model/record/WorkerModelSwapModel";
export * from "./model/record/DispatchReadsModel";
export {PrerequisitesRules} from "./model/rules/PrerequisitesRules";
export * from "./kernel/Types";
