import { BadRequestException } from '@nestjs/common';

type Fields = Record<string, unknown>;

/** Rejects unknown fields, so a typo in a limit is not silently replaced by the default. */
export function readObject(body: unknown, allowed: string[]): Fields {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    throw new BadRequestException('Request body must be a JSON object');
  }
  const unknown = Object.keys(body).find((key) => !allowed.includes(key));
  if (unknown) throw new BadRequestException(`Unknown field "${unknown}"`);
  return body as Fields;
}

export function optionalNumber(
  body: Fields,
  name: string,
  { min, max, whole = false }: { min: number; max: number; whole?: boolean },
): number | undefined {
  const value = body[name];
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || value < min || value > max || (whole && !Number.isInteger(value))) {
    throw new BadRequestException(`"${name}" must be a ${whole ? 'whole ' : ''}number from ${min} to ${max}`);
  }
  return value;
}

export function optionalBoolean(body: Fields, name: string): boolean | undefined {
  const value = body[name];
  if (value !== undefined && typeof value !== 'boolean') {
    throw new BadRequestException(`"${name}" must be true or false`);
  }
  return value;
}

export function optionalDate(body: Fields, name: string): Date | undefined {
  const value = body[name];
  if (value === undefined) return undefined;
  const date = new Date(typeof value === 'string' ? value : NaN);
  if (Number.isNaN(date.getTime())) throw new BadRequestException(`"${name}" must be a date such as 2027-01-31`);
  return date;
}
