import { Router } from 'express';
import { z } from 'zod';
import { OrdersController } from '../controllers/orders.controller.js';
import { createAdditionPayment, verifyAdditionPayment } from '../controllers/orderAdditions.controller.js';
import { validate } from '../middleware/validate.js';
import { placeCheckoutRoute } from './checkout.routes.js';
import { requireCustomer } from '../middleware/customerAuth.middleware.js';
import { requireAdmin, requirePermission } from '../middleware/adminAuth.middleware.js';

export { placeCheckoutSchema } from './checkout.routes.js';

const router = Router();
const ordersController = new OrdersController();

const addItemsSchema = z.object({
  items: z.array(z.object({
    product_id: z.string().uuid(),
    quantity: z.number().int().positive()
  })).min(1, 'No items to add')
});

const verifyAdditionSchema = z.object({
  request_id: z.string().uuid(),
  razorpay_payment_id: z.string().min(1),
  razorpay_order_id: z.string().min(1),
  razorpay_signature: z.string().min(1)
});

const createOrderSchema = z.object({
  customer_id: z.string().uuid('Invalid customer ID'),
  delivery_address: z.string().min(5, 'Address too short'),
  delivery_latitude: z.number().min(-90).max(90),
  delivery_longitude: z.number().min(-180).max(180),
  payment_method: z.string().min(1, 'Payment method required'),
  cart_items: z.array(z.object({
    product_id: z.string(),
    product_name: z.string(),
    store_id: z.string(),
    unit_price: z.number().positive(),
    quantity: z.number().int().positive(),
    unit: z.string().optional(),
    image_url: z.string().optional()
  })).min(1, 'Cart must have at least one item'),
  notes: z.string().optional(),
  coupon_id: z.string().optional()
});

router.post('/place', ...placeCheckoutRoute);
// SECURITY-010: /create now requires requireCustomer (was unauthenticated,
// trusting customer_id + cart_items[].unit_price straight from the request
// body); the controller overwrites req.body.customer_id with req.customerId
// and reprices every item server-side from master_products before use.
router.post(
  '/create',
  requireCustomer,
  validate(createOrderSchema),
  ordersController.createOrder.bind(ordersController)
);
router.get('/customer/:customerId', requireCustomer, ordersController.getCustomerOrders.bind(ordersController));
router.get('/:orderId', requireCustomer, ordersController.getOrderById.bind(ordersController));
router.patch('/:orderId/status', requireAdmin, requirePermission('orders.edit'), ordersController.updateOrderStatus.bind(ordersController));
router.post('/:orderId/cancel', requireCustomer, ordersController.cancelOrder.bind(ordersController));
router.post('/:orderId/add-items/create-payment', requireCustomer, validate(addItemsSchema), createAdditionPayment);
router.post('/:orderId/add-items/verify-payment', requireCustomer, validate(verifyAdditionSchema), verifyAdditionPayment);

export default router;
