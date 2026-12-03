import { Router } from 'express';
import { QtySetupController } from '../controllers/qty-setup.controller.js';
import { authenticateToken } from '../middleware/auth.middleware.js';
import { requirePlanCheckListPermission } from '../middleware/role.middleware.js';

const router = Router();

router.use(authenticateToken);

// Every signed-in user may read it; saving uses the Plan Check List setup permission.
router.get('/', QtySetupController.get);
router.put('/', requirePlanCheckListPermission, QtySetupController.save);

export default router;
