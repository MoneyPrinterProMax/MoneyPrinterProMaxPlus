export function isWebAuthnSupported(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof navigator !== "undefined" &&
    typeof window.PublicKeyCredential !== "undefined" &&
    Boolean(navigator.credentials?.create) &&
    Boolean(navigator.credentials?.get)
  );
}

export function base64UrlToArrayBuffer(value: string): ArrayBuffer {
  const padded = value
    .replace(/-/g, "+")
    .replace(/_/g, "/")
    .padEnd(Math.ceil(value.length / 4) * 4, "=");
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes.buffer;
}

export function arrayBufferToBase64Url(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  let binary = "";
  for (let i = 0; i < bytes.byteLength; i += 1) {
    binary += String.fromCharCode(bytes[i] ?? 0);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

interface CredentialDescriptorJson {
  id: string;
  type: PublicKeyCredentialType;
  transports?: AuthenticatorTransport[];
}

export async function createPasskeyCredential(
  optionsJson: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  if (!isWebAuthnSupported()) {
    throw new Error("Trình duyệt chưa hỗ trợ Passkey");
  }
  const userObj = (optionsJson.user ?? {}) as Record<string, unknown>;
  const excludeList = Array.isArray(optionsJson.excludeCredentials)
    ? (optionsJson.excludeCredentials as CredentialDescriptorJson[])
    : [];

  const publicKey: PublicKeyCredentialCreationOptions = {
    ...(optionsJson as unknown as PublicKeyCredentialCreationOptions),
    challenge: base64UrlToArrayBuffer(String(optionsJson.challenge ?? "")),
    user: {
      ...(userObj as unknown as PublicKeyCredentialUserEntity),
      id: base64UrlToArrayBuffer(String(userObj.id ?? "")),
    },
    excludeCredentials: excludeList.map((item) => ({
      ...item,
      id: base64UrlToArrayBuffer(item.id),
    })),
  };

  const credential = (await navigator.credentials.create({
    publicKey,
  })) as PublicKeyCredential | null;
  if (!credential) {
    throw new Error("Đã hủy tạo Passkey");
  }
  const response = credential.response as AuthenticatorAttestationResponse & {
    getTransports?: () => string[];
  };
  return {
    id: credential.id,
    rawId: arrayBufferToBase64Url(credential.rawId),
    type: credential.type,
    authenticatorAttachment: credential.authenticatorAttachment ?? undefined,
    clientExtensionResults: credential.getClientExtensionResults?.() ?? {},
    response: {
      clientDataJSON: arrayBufferToBase64Url(response.clientDataJSON),
      attestationObject: arrayBufferToBase64Url(response.attestationObject),
      transports:
        typeof response.getTransports === "function" ? response.getTransports() : undefined,
    },
  };
}

export async function getPasskeyAssertion(
  optionsJson: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  if (!isWebAuthnSupported()) {
    throw new Error("Trình duyệt chưa hỗ trợ Passkey");
  }
  const allowList = Array.isArray(optionsJson.allowCredentials)
    ? (optionsJson.allowCredentials as CredentialDescriptorJson[])
    : [];

  const publicKey: PublicKeyCredentialRequestOptions = {
    ...(optionsJson as unknown as PublicKeyCredentialRequestOptions),
    challenge: base64UrlToArrayBuffer(String(optionsJson.challenge ?? "")),
    allowCredentials: allowList.map((item) => ({
      ...item,
      id: base64UrlToArrayBuffer(item.id),
    })),
  };

  const credential = (await navigator.credentials.get({ publicKey })) as PublicKeyCredential | null;
  if (!credential) {
    throw new Error("Đã hủy xác thực Passkey");
  }
  const response = credential.response as AuthenticatorAssertionResponse;
  return {
    id: credential.id,
    rawId: arrayBufferToBase64Url(credential.rawId),
    type: credential.type,
    authenticatorAttachment: credential.authenticatorAttachment ?? undefined,
    clientExtensionResults: credential.getClientExtensionResults?.() ?? {},
    response: {
      clientDataJSON: arrayBufferToBase64Url(response.clientDataJSON),
      authenticatorData: arrayBufferToBase64Url(response.authenticatorData),
      signature: arrayBufferToBase64Url(response.signature),
      userHandle: response.userHandle ? arrayBufferToBase64Url(response.userHandle) : null,
    },
  };
}
