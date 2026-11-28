"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.forgotPasswordLimiter = exports.otpVerifyLimiter = exports.otpSendLimiter = exports.registerLimiter = exports.unifiedLoginLimiter = void 0;
const express_rate_limit_1 = __importDefault(require("express-rate-limit"));
/**
 * Factory for creating standardized rate limiters with:
 * - standard Draft-7 headers (`RateLimit-Limit`, `RateLimit-Remaining`, `RateLimit-Reset`)
 * - standard `Retry-After` header in seconds
 * - safe, uniform JSON 429 response that never discloses account existence
 * - reverse proxy IP support (honors Express trust proxy setting)
 */
function createLimiter(windowMs, max, message) {
    return (0, express_rate_limit_1.default)({
        windowMs,
        max,
        standardHeaders: 'draft-7',
        legacyHeaders: false,
        handler: (req, res) => {
            const retryAfterSeconds = Math.ceil(windowMs / 1000);
            res.setHeader('Retry-After', String(retryAfterSeconds));
            res.status(429).json({
                ok: false,
                error: message,
                retryAfterSeconds,
            });
        },
    });
}
/**
 * Rate limiter for unified login & admin login endpoints.
 * 15 requests per 15 minutes per IP.
 */
exports.unifiedLoginLimiter = createLimiter(15 * 60 * 1000, 15, 'Too many login attempts. Please wait 15 minutes before trying again.');
/**
 * Rate limiter for player account registration endpoint.
 * 10 requests per 30 minutes per IP.
 */
exports.registerLimiter = createLimiter(30 * 60 * 1000, 10, 'Too many registration attempts. Please wait 30 minutes before trying again.');
/**
 * Rate limiter for sending verification OTPs.
 * 5 requests per 10 minutes per IP.
 */
exports.otpSendLimiter = createLimiter(10 * 60 * 1000, 5, 'Too many verification code requests. Please wait 10 minutes before requesting another code.');
/**
 * Rate limiter for verifying OTPs.
 * 10 attempts per 15 minutes per IP (prevents brute-forcing 6-digit OTP codes).
 */
exports.otpVerifyLimiter = createLimiter(15 * 60 * 1000, 10, 'Too many verification attempts. Please wait 15 minutes before trying again.');
/**
 * Rate limiter for password reset requests.
 * 5 requests per 15 minutes per IP.
 */
exports.forgotPasswordLimiter = createLimiter(15 * 60 * 1000, 5, 'Too many password reset requests. Please wait 15 minutes before trying again.');
