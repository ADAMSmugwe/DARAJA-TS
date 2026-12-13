import { AxiosInstance } from 'axios';
import * as crypto from 'crypto';
import { B2CRequest, B2CResponse, MpesaConfig, RequestOptions } from '../core/types';
import { TokenManager } from '../core/token';
import { formatPhoneNumber, validateAmount, validateUrl } from '../core/utils';
import { ValidationError, MissingConfigError } from '../core/errors';
import { authenticatedPost } from '../core/client';

export class B2CService {
  private readonly httpClient: AxiosInstance;
  private readonly tokenManager: TokenManager;
  private readonly config: MpesaConfig;

  constructor(httpClient: AxiosInstance, tokenManager: TokenManager, config: MpesaConfig) {
    this.httpClient = httpClient;
    this.tokenManager = tokenManager;
    this.config = config;
  }

  public async sendPayment(
    params: B2CRequest,
    requestOptions?: RequestOptions,
  ): Promise<B2CResponse> {
    this.validateB2CParams(params);

    const {
      amount,
      phone,
      commandId,
      occasion,
      remarks,
      resultUrl,
      timeoutUrl,
      originatorConversationId,
      apiVersion,
    } = params;

    const version = apiVersion ?? 'v1';
    if (version !== 'v1' && version !== 'v3') {
      throw new ValidationError(`Invalid B2C apiVersion: ${String(version)}. Must be 'v1' or 'v3'`);
    }

    validateAmount(amount);
    const formattedPhone = formatPhoneNumber(phone);

    const finalResultUrl = resultUrl || this.config.resultUrl;
    const finalTimeoutUrl = timeoutUrl || this.config.timeoutUrl;

    if (!finalResultUrl) {
      throw new ValidationError('Result URL is required');
    }
    if (!finalTimeoutUrl) {
      throw new ValidationError('Timeout URL is required');
    }

    validateUrl(finalResultUrl, 'resultUrl');
    validateUrl(finalTimeoutUrl, 'timeoutUrl');

    if (!this.config.initiatorName) {
      throw new MissingConfigError('initiatorName');
    }
    if (!this.config.securityCredential) {
      throw new MissingConfigError('securityCredential');
    }

    const requestBody: Record<string, unknown> = {
      InitiatorName: this.config.initiatorName,
      SecurityCredential: this.config.securityCredential,
      CommandID: commandId || 'BusinessPayment',
      Amount: amount,
      PartyA: this.config.shortcode,
      PartyB: formattedPhone,
      Remarks: remarks || 'B2C Payment',
      QueueTimeOutURL: finalTimeoutUrl,
      ResultURL: finalResultUrl,
      Occasion: occasion || 'Payment',
    };

    if (version === 'v3') {
      requestBody.OriginatorConversationID =
        originatorConversationId || requestOptions?.idempotencyKey || crypto.randomUUID();
    } else if (originatorConversationId) {
      requestBody.OriginatorConversationID = originatorConversationId;
    }

    const endpoint =
      version === 'v3' ? '/mpesa/b2c/v3/paymentrequest' : '/mpesa/b2c/v1/paymentrequest';

    return authenticatedPost<B2CResponse>(
      this.httpClient,
      this.tokenManager,
      endpoint,
      requestBody,
      {
        maxRetries: this.config.maxRetries ?? 3,
        idempotent: false,
        supportsIdempotency: true,
      },
      requestOptions,
    );
  }

  private validateB2CParams(params: B2CRequest): void {
    if (params.amount === undefined || params.amount === null) {
      throw new ValidationError('Amount is required');
    }
    if (!params.phone) {
      throw new ValidationError('Phone number is required');
    }
    if (!this.config.shortcode) {
      throw new MissingConfigError('shortcode');
    }
  }
}

export function createB2CService(
  httpClient: AxiosInstance,
  tokenManager: TokenManager,
  config: MpesaConfig,
): B2CService {
  return new B2CService(httpClient, tokenManager, config);
}
