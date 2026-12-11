/** 账号额度数值：本项目不读取宿主令牌，故无额度数据源——`balanceView` 恒返回不可用，看板按字段缺失处理、不显示额度格。
 *  保留本模块仅为使调用方无须各自判定。 */

// 余额视图。字段名固定，看板顶栏与 `/api/usage` 共用。
export interface BalanceView {
  // 是否取得了真实数值
  available: boolean;
  // 余额（积分）
  credit: number | null;
  // 已用（积分），账号级
  credit_used: number | null;
  // 单位
  credit_unit: string;
  // 数据来源描述
  source: string;
  // 数值时间（ISO）；未读取到时为空串
  at: string;
  // 不可用原因，可用时为空串。
  reason: string;
  // 账号标识，取 uid 前 8 位。
  account: string;
  // 刷新失败的说明；非空表示数值沿用上一次的数值。
  stale: string;
}


const REASON = "不读取宿主令牌，账号额度不可用";

export class BalanceService {
  private static instance: BalanceService | null = null;

  static of(): BalanceService {
    return (BalanceService.instance ??= new BalanceService());
  }

  private unavailable(reason: string, source = "", account = ""): BalanceView {
    return {
      available: false,
      credit: null,
      credit_used: null,
      credit_unit: "积分",
      source,
      at: "",
      reason: reason.startsWith("无法获取") ? reason : `无法获取：${reason}`,
      account,
      stale: "",
    };
  }

  /**
   * 余额数值。
   *
   * 参数保留是为了不修改调用方签名：任务根与数值无关，本实现不使用。
   */
  balanceView(_root: string): BalanceView {
    if (process.env.CAPITALIST_USAGE_BALANCE === "0") {
      return BalanceService.of().unavailable("余额查询已关闭（CAPITALIST_USAGE_BALANCE=0）");
    }
    return BalanceService.of().unavailable(REASON);
  }

  // 测试用：清理缓存。当前实现无缓存，保留空函数以避免调用方分支。
  __resetBalance(): void {
    // 无缓存可清理。
  }
}
