// Code by Claude
export default class SimplePrecisionMath {
    /**
     * 获取数字的小数位数
     */
    static getDecimalLength(num) {
        if (!Number.isFinite(num)) return 0;
        const str = num.toString().toLowerCase();
        if (str.includes("e")) {
            const [coeff, expStr] = str.split("e");
            const exp = Number.parseInt(expStr, 10);
            const fracLen = coeff.includes(".") ? coeff.length - coeff.indexOf(".") - 1 : 0;
            return Math.max(0, fracLen - exp);
        }
        const decimalIndex = str.indexOf(".");
        return decimalIndex === -1 ? 0 : str.length - decimalIndex - 1;
    }

    /**
     * 乘法
     */
    static multiply(a, b, decimals = 12) {
        const result = Number(a) * Number(b);
        return Number.isFinite(result) ? Number(result.toFixed(Math.min(100, Math.max(0, decimals)))) : result;
    }

    /**
     * 除法
     */
    static divide(a, b, decimals = 12) {
        if (Number(b) === 0) {
            throw new Error("除数不能为0");
        }
        const result = Number(a) / Number(b);
        return Number.isFinite(result) ? Number(result.toFixed(Math.min(100, Math.max(0, decimals)))) : result;
    }

    /**
     * 加法
     */
    static add(a, b, decimals = 15) {
        if (!Number.isFinite(a) || !Number.isFinite(b)) return Number(a) + Number(b);
        const numA = Number(a.toFixed(decimals));
        const numB = Number(b.toFixed(decimals));

        const lenA = SimplePrecisionMath.getDecimalLength(numA);
        const lenB = SimplePrecisionMath.getDecimalLength(numB);
        const maxLen = Math.min(12, Math.max(lenA, lenB));
        const factor = 10 ** maxLen;

        const intA = Math.round(numA * factor);
        const intB = Math.round(numB * factor);

        return Number(((intA + intB) / factor).toFixed(decimals));
    }

    /**
     * 减法
     */
    static subtract(a, b, decimals = 15) {
        if (!Number.isFinite(a) || !Number.isFinite(b)) return Number(a) - Number(b);
        const numA = Number(a.toFixed(decimals));
        const numB = Number(b.toFixed(decimals));

        const lenA = SimplePrecisionMath.getDecimalLength(numA);
        const lenB = SimplePrecisionMath.getDecimalLength(numB);
        const maxLen = Math.min(12, Math.max(lenA, lenB));
        const factor = 10 ** maxLen;

        const intA = Math.round(numA * factor);
        const intB = Math.round(numB * factor);

        return Number(((intA - intB) / factor).toFixed(decimals));
    }
}
