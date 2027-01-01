/** 查詢失敗類的狀態文字（不是真正貨態，不可覆寫資料庫內已有的貨態） */
const FAILURE_PATTERN = /failed|HTTP|查詢失敗|驗證碼|OCR|已停用|尚未支援|未回結果|逾時|沒有開起來|Chrome/i

export function isTrackingFailureText(statusText: string | null | undefined): boolean {
  return FAILURE_PATTERN.test(statusText ?? '')
}
