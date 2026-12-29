// 日志脱敏：坐标只保留 2 位小数网格（约 1.1 km），错误文本中的路径/查询凭据打码。
export function formatCoordBucket(latitude, longitude) {
    const bucket = value => {
        const number = Number(value);
        return Number.isFinite(number) ? number.toFixed(2) : "?";
    };
    return `${bucket(latitude)},${bucket(longitude)}`;
}

export function sanitizeErrorMessage(error) {
    const text = error instanceof Error ? `${error.name}: ${error.message}` : String(error ?? "");
    return text
        .replace(/(api\.caiyunapp\.com\/v2\.6\/)[^/\s]+/gi, "$1***")
        .replace(/([?&](?:token|key|api[-_]?key|sig)=)[^&\s]+/gi, "$1***")
        .replace(/(x-(?:qw-api-key|proxy-auth)\s*[:=]\s*)[^\s,;]+/gi, "$1***")
        .replace(/(authorization\s*[:=]\s*(?:bearer|hhmac)\s+)[^\s,;]+/gi, "$1***");
}
