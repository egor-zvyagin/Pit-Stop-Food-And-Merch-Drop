/**
 * Pit Stop v3: Zod Validation Schemas
 * Canonical request validation for all API endpoints.
 */
import { z } from 'zod';
import { isValidTicketCode, normaliseTicketCode, TICKET_CODE_RULE } from '@/lib/ticketCode';

// --- Shared limits ---
/** Most units of one line. The fan app's quantity stepper stops here too. */
export const MAX_QUANTITY_PER_LINE = 20;
/**
 * Most lines in one order. The same item with different options is two
 * lines, and the menu allows 28 distinct lines, so the app cannot reach this.
 */
export const MAX_LINES_PER_ORDER = 40;

/**
 * A ticket code, trimmed and upper-cased. The shape rule lives in
 * lib/ticketCode.ts and is the same one the fan app applies, so a code the
 * app accepts is never refused here.
 */
export const TicketCodeSchema = z
  .string({ error: 'ticketCode is required' })
  .transform(normaliseTicketCode)
  .refine((code) => code.length > 0, 'ticketCode is required')
  .refine((code) => code.length === 0 || isValidTicketCode(code), TICKET_CODE_RULE);

const ItemIdSchema = z.string().trim().min(1).max(64);

// --- POST /api/orders ---
export const CreateOrderSchema = z.object({
  items: z
    .array(
      z.object({
        // The catalogue ID of the item. `id` and `sku` are older names for it.
        // Names, prices and images are never read from the request: they come
        // from the catalogue, and an ID that is not on the menu is refused.
        itemId: ItemIdSchema.optional(),
        id: ItemIdSchema.optional(),
        sku: ItemIdSchema.optional(),
        quantity: z
          .number()
          .int()
          .positive('Quantity must be a positive integer')
          .max(MAX_QUANTITY_PER_LINE, `No more than ${MAX_QUANTITY_PER_LINE} of one item per order`),
        // Kitchen option IDs from the catalogue, e.g. ["no-pickles"].
        options: z.array(z.string().max(40)).max(8).optional(),
      })
    )
    .min(1, 'Order must contain at least one item')
    .max(MAX_LINES_PER_ORDER, `No more than ${MAX_LINES_PER_ORDER} lines per order`),
  pickupStationId: z.string().trim().max(8).optional(),
  stationId: z.string().trim().max(8).optional(), // alias used by existing clients
  ticketCode: TicketCodeSchema,
  promoCode: z.string().trim().max(32).optional(),
  isGroupOrder: z.boolean().optional().default(false),
  seatNote: z.string().max(200).optional(),
  // Accepted for older clients but ignored: the server prices every order
  // at the race flag it holds, never at one the client claims.
  circuitStatus: z.string().max(40).optional(),
});
export type CreateOrderInput = z.infer<typeof CreateOrderSchema>;

// --- PATCH /api/orders/[id]/status ---
export const UpdateOrderStatusSchema = z.object({
  status: z.preprocess(
    (val) => (val === 'COLLECTED' ? 'COMPLETED' : val),
    z.enum(['PREPARING', 'READY_FOR_PICKUP', 'COMPLETED'])
  ),
  pinCode: z.string().max(16).optional(),
  // The order's signed pass, as returned when the order was placed. It
  // proves ownership the way the PIN does, but cannot be guessed.
  pass: z.string().max(16384).optional(),
});
export type UpdateOrderStatusInput = z.infer<typeof UpdateOrderStatusSchema>;

// --- POST /api/payment/checkout ---
export const CheckoutSchema = z.object({
  orderId: z.string().min(1, 'orderId is required').max(32),
  method: z
    .enum(['apple_pay', 'google_pay', 'credit_card', 'grand_prix_points'])
    .optional(),
  // keep paymentMethod as alias
  paymentMethod: z
    .enum(['apple_pay', 'google_pay', 'credit_card', 'grand_prix_points'])
    .optional(),
  amount: z.number().nonnegative('Amount must be non-negative'),
  currency: z.string().max(8).optional().default('AUD'),
  pointsRedeemed: z.number().int().nonnegative().optional().default(0),
  idempotencyKey: z.string().max(128).optional(),
  // The order's collection PIN: proves the caller owns the order being paid.
  pinCode: z.string().max(16).optional(),
  // The order's signed pass: proves the same thing and cannot be guessed.
  pass: z.string().max(16384).optional(),
});
export type CheckoutInput = z.infer<typeof CheckoutSchema>;

// --- POST /api/auth/verify-ticket ---
export const VerifyTicketSchema = z.object({
  ticketCode: TicketCodeSchema,
});
export type VerifyTicketInput = z.infer<typeof VerifyTicketSchema>;

// --- PATCH /api/circuit/status ---
export const UpdateCircuitStatusSchema = z.object({
  flag: z.enum(['GREEN_FLAG', 'SAFETY_CAR', 'RED_FLAG', 'POST_RACE']),
  message: z.string().max(300).optional(),
});
export type UpdateCircuitStatusInput = z.infer<typeof UpdateCircuitStatusSchema>;

// --- POST /api/inventory/restock ---
export const InventoryRestockSchema = z.object({
  mode: z.enum(['restock_all', 'flash_drop']),
  itemId: z.string().trim().max(64).optional(),
  stock: z.number().int().nonnegative().max(10000).optional(),
});
export type InventoryRestockInput = z.infer<typeof InventoryRestockSchema>;
