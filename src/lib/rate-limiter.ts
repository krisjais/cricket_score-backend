import rateLimit from 'express-rate-limit'
import type { Request, Response } from 'express'

/**
 * Factory for creating standardized rate limiters with:
 * - standard Draft-7 headers (`RateLimit-Limit`, `RateLimit-Remaining`, `RateLimit-Reset`)
 * - standard `Retry-After` header in seconds
 * - safe, uniform JSON 429 response that never discloses account existence
 * - reverse proxy IP support (honors Express trust proxy setting)
 */
function createLimiter(windowMs: number, max: number, message: string) {
  return rateLimit({
    windowMs,
    max,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    handler: (req: Request, res: Response) => {
      const retryAfterSeconds = Math.ceil(windowMs / 1000)
      res.setHeader('Retry-After', String(retryAfterSeconds))
      res.status(429).json({
        ok: false,
        error: message,
        retryAfterSeconds,
      })
    },
  })
}

/**
 * Rate limiter for unified login & admin login endpoints.
 * 15 requests per 15 minutes per IP.
 */
export const unifiedLoginLimiter = createLimiter(
  15 * 60 * 1000,
  15,
  'Too many login attempts. Please wait 15 minutes before trying again.'
)

/**
 * Rate limiter for player account registration endpoint.
 * 10 requests per 30 minutes per IP.
 */
export const registerLimiter = createLimiter(
  30 * 60 * 1000,
  10,
  'Too many registration attempts. Please wait 30 minutes before trying again.'
)

/**
 * Rate limiter for sending verification OTPs.
 * 5 requests per 10 minutes per IP.
 */
export const otpSendLimiter = createLimiter(
  10 * 60 * 1000,
  5,
  'Too many verification code requests. Please wait 10 minutes before requesting another code.'
)

/**
 * Rate limiter for verifying OTPs.
 * 10 attempts per 15 minutes per IP (prevents brute-forcing 6-digit OTP codes).
 */
export const otpVerifyLimiter = createLimiter(
  15 * 60 * 1000,
  10,
  'Too many verification attempts. Please wait 15 minutes before trying again.'
)

/**
 * Rate limiter for password reset requests.
 * 5 requests per 15 minutes per IP.
 */
export const forgotPasswordLimiter = createLimiter(
  15 * 60 * 1000,
  5,
  'Too many password reset requests. Please wait 15 minutes before trying again.'
)
