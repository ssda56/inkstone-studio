/** User-facing error text helpers. Never pass these strings to diagnostics without sanitising. */
export function getErrorMessage(error: unknown, fallback = '操作未完成，请稍后重试'): string {
  const raw = error instanceof Error ? error.message : typeof error === 'string' ? error : '';
  const clean = raw.replace(/\s+/g, ' ').trim();
  return clean ? clean.slice(0, 180) : fallback;
}

const EXPORT_ERROR_TEXT: Record<string, string> = {
  UNSUPPORTED_FORMAT: '不支持这种导出格式',
  NOTE_NOT_FOUND: '要导出的文稿已不存在',
  ZIP_BAD_ARCHIVE: '所选文件不是有效的 ZIP 备份',
  ZIP_SLIP: '备份包含不安全的文件路径，已拒绝导入',
  ZIP_TOO_LARGE: '备份解压后超过安全大小上限，已拒绝导入',
  ZIP_BOMB_RATIO: '备份压缩比异常，已拒绝解压',
  ZIP_TOO_MANY_ENTRIES: '备份条目数量超过安全上限，已拒绝导入',
  ZIP_MISSING_MANIFEST: '备份缺少清单文件，无法识别为砚台整库备份',
  ZIP_INVALID_MANIFEST: '备份清单格式不正确或内容不完整',
  ZIP_UNSUPPORTED_VERSION: '备份来自不受支持的版本，请升级砚台后再试',
  ZIP_CHECKSUM_MISMATCH: '备份文件校验不一致，文件可能已损坏',
  ZIP_MISSING_ENTRY: '备份缺少清单中声明的文件条目',
  ZIP_ROLLBACK_FAILED: '导入失败后的回滚未能完全完成，请先导出当前文库并查看诊断日志',
  STORAGE_READ_ONLY: '当前处于只读安全模式，无法写入内容',
  IMAGE_ENCODE_FAILED: '长图编码失败，请稍后重试',
  EXPORT_ABORTED: '操作已取消',
};

/** Maps storage/export error codes to concise Chinese text; unknown errors fall back to a safe message. */
export function describeExportError(error: unknown, fallback = '操作未完成，请稍后重试'): string {
  const code = getErrorCode(error);
  return EXPORT_ERROR_TEXT[code] ?? getErrorMessage(error, fallback);
}

export function getErrorCode(error: unknown): string {
  if (error && typeof error === 'object' && 'code' in error) {
    const code = (error as { code?: unknown }).code;
    if (typeof code === 'string' && /^[A-Za-z0-9_.-]{1,48}$/.test(code)) return code;
  }
  if (error instanceof Error && /^[A-Za-z]{1,40}$/.test(error.name)) return error.name;
  return 'UNKNOWN';
}
