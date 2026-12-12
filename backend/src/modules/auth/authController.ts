import { Request, Response } from 'express';
import { AuthService } from './authService.js';
import { getRefreshTokenCookieOptions, getClearRefreshTokenCookieOptions } from '../../gateway/csrfProtect.js';
import { sanitizeErrorMessage } from '../../utils/sanitizeError.js';

export class AuthController {
  private service: AuthService;

  constructor(service?: AuthService) {
    this.service = service || new AuthService();
  }

  registerOrg = async (req: Request, res: Response): Promise<void> => {
    const requestId = req.requestId || 'unknown';
    const clientIp = req.ip || '127.0.0.1';

    try {
      const result = await this.service.registerOrg(req.body, clientIp, requestId);
      res.status(201).json(result);
    } catch (err: unknown) {
      const rawMessage = err instanceof Error ? err.message : 'Registration failed';
      const message = sanitizeErrorMessage(rawMessage, 'Registration failed');
      if (rawMessage.includes('ALREADY_EXISTS')) {
        res.status(409).json({
          error: {
            code: rawMessage.includes('SLUG') ? 'SLUG_ALREADY_EXISTS' : 'EMAIL_ALREADY_EXISTS',
            message,
            requestId,
          },
        });
        return;
      }

      res.status(400).json({
        error: {
          code: 'REGISTRATION_FAILED',
          message,
          requestId,
        },
      });
    }
  };

  login = async (req: Request, res: Response): Promise<void> => {
    const requestId = req.requestId || 'unknown';
    const clientIp = req.ip || '127.0.0.1';

    try {
      const { refreshToken, ...responseBody } = await this.service.login(req.body, clientIp, requestId);

      // Set HttpOnly, Secure, SameSite refresh token cookie
      res.cookie('refreshToken', refreshToken, getRefreshTokenCookieOptions());

      res.status(200).json(responseBody);
    } catch (err: unknown) {
      const rawMessage = err instanceof Error ? err.message : 'Login failed';
      const isAuthError = rawMessage.includes('INVALID_CREDENTIALS') || rawMessage.includes('USER_INACTIVE');
      const isSuspended = rawMessage.includes('TENANT_SUSPENDED');
      const safeFallback = isSuspended
        ? 'Organization is suspended'
        : isAuthError
        ? 'Invalid email or password'
        : 'Login failed';
      const message = sanitizeErrorMessage(rawMessage, safeFallback);

      res.status(isSuspended ? 403 : isAuthError ? 401 : 400).json({
        error: {
          code: isSuspended ? 'TENANT_SUSPENDED' : isAuthError ? 'UNAUTHORIZED' : 'LOGIN_FAILED',
          message,
          requestId,
        },
      });
    }
  };

  refresh = async (req: Request, res: Response): Promise<void> => {
    const requestId = req.requestId || 'unknown';
    const clientIp = req.ip || '127.0.0.1';

    // Extract refresh token from HttpOnly cookie or validated fallback request body
    const cookieToken = (req.cookies as Record<string, unknown> | undefined)?.refreshToken;
    const rawToken = cookieToken ?? (req.body as Record<string, unknown> | undefined)?.refreshToken;
    const refreshToken = typeof rawToken === 'string' ? rawToken.trim() : '';

    if (!refreshToken || refreshToken.length > 2048) {
      res.status(401).json({
        error: {
          code: 'MISSING_REFRESH_TOKEN',
          message: 'Valid refresh token cookie or body payload is required',
          requestId,
        },
      });
      return;
    }

    try {
      const { newRefreshToken, ...responseBody } = await this.service.refresh(refreshToken, clientIp, requestId);

      // Update HttpOnly cookie with freshly rotated token
      res.cookie('refreshToken', newRefreshToken, getRefreshTokenCookieOptions());

      res.status(200).json(responseBody);
    } catch (err: unknown) {
      const rawMessage = err instanceof Error ? err.message : 'Token refresh failed';
      const isReuse = rawMessage.includes('REUSE_DETECTED');
      const safeFallback = isReuse ? 'Session terminated due to token reuse detection' : 'Token refresh failed';
      const message = sanitizeErrorMessage(rawMessage, safeFallback);
      // Clear compromised/invalid cookie with matching environment attributes
      res.clearCookie('refreshToken', getClearRefreshTokenCookieOptions());

      res.status(401).json({
        error: {
          code: isReuse ? 'TOKEN_REUSE_DETECTED' : 'UNAUTHORIZED',
          message,
          requestId,
        },
      });
    }
  };

  logout = async (req: Request, res: Response): Promise<void> => {
    const requestId = req.requestId || 'unknown';
    const clientIp = req.ip || '127.0.0.1';
    const familyId = req.auth?.familyId;
    const rawCookie = (req.cookies as Record<string, unknown> | undefined)?.refreshToken;
    const rawBodyToken = (req.body as Record<string, unknown> | undefined)?.refreshToken;
    const refreshToken =
      typeof rawCookie === 'string' ? rawCookie : typeof rawBodyToken === 'string' ? rawBodyToken : undefined;

    if (familyId) {
      try {
        await this.service.logout(familyId, clientIp, requestId, refreshToken);
      } catch (err: unknown) {
        if (process.env.NODE_ENV !== 'test') {
          // eslint-disable-next-line no-console
          console.warn('[Auth Logout Revocation Warning]:', sanitizeErrorMessage(err, 'Session revocation failed'));
        }
      }
    }

    // Clear refresh token cookie on client with matching environment attributes
    res.clearCookie('refreshToken', getClearRefreshTokenCookieOptions());

    res.status(200).json({
      message: 'Logged out successfully. Active sessions revoked.',
      requestId,
    });
  };

  switchOrg = async (req: Request, res: Response): Promise<void> => {
    const requestId = req.requestId || 'unknown';
    const clientIp = req.ip || '127.0.0.1';

    if (!req.auth) {
      res.status(401).json({
        error: { code: 'UNAUTHORIZED', message: 'Authentication required', requestId },
      });
      return;
    }

    try {
      const { refreshToken, ...responseBody } = await this.service.switchOrg(
        req.body,
        req.auth.userId,
        req.auth.familyId,
        clientIp,
        requestId
      );

      // Set new refresh token cookie for the new organization session
      res.cookie('refreshToken', refreshToken, getRefreshTokenCookieOptions());

      res.status(200).json(responseBody);
    } catch (err: unknown) {
      const rawMessage = err instanceof Error ? err.message : 'Failed to switch organization';
      const isSuspended = rawMessage.includes('TENANT_SUSPENDED');
      const isInactive = rawMessage.includes('USER_INACTIVE');
      const isForbidden = rawMessage.includes('FORBIDDEN') || isSuspended || isInactive;
      const code = isSuspended
        ? 'TENANT_SUSPENDED'
        : isInactive
        ? 'USER_INACTIVE'
        : isForbidden
        ? 'FORBIDDEN'
        : 'SWITCH_ORG_FAILED';
      const safeFallback = isSuspended
        ? 'Target organization is suspended'
        : isForbidden
        ? 'You do not have active membership in the target organization'
        : 'Failed to switch organization';
      const message = sanitizeErrorMessage(rawMessage, safeFallback);

      res.status(isForbidden ? 403 : 400).json({
        error: {
          code,
          message,
          requestId,
        },
      });
    }
  };

  getMe = async (req: Request, res: Response): Promise<void> => {
    const requestId = req.requestId || 'unknown';

    if (!req.auth) {
      res.status(401).json({
        error: { code: 'UNAUTHORIZED', message: 'Authentication required', requestId },
      });
      return;
    }

    try {
      const result = await this.service.getMe(req.auth.userId, req.auth.orgId);
      res.status(200).json(result);
    } catch (err: unknown) {
      const message = sanitizeErrorMessage(err, 'Failed to retrieve profile');
      res.status(404).json({
        error: { code: 'NOT_FOUND', message, requestId },
      });
    }
  };
}
