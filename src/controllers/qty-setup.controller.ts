import { Request, Response } from 'express';
import { QtySetupService } from '../services/qty-setup.service.js';
import { HttpError } from '../utils/http-error.js';

export class QtySetupController {
  /** GET /api/qty-setup: every signed-in user (order pages read it); never answers 403. */
  static async get(req: Request, res: Response): Promise<void> {
    res.set('Cache-Control', 'no-store');
    try {
      res.status(200).json(await QtySetupService.get(req.user));
    } catch (err: any) {
      console.error('Qty Setup load error:', err);
      res.status(500).json({ message: 'Could not load Qty Setup.' });
    }
  }

  /** PUT /api/qty-setup `{items, version}`: Admin or menus.dataManagement.planCheckList. */
  static async save(req: Request, res: Response): Promise<void> {
    res.set('Cache-Control', 'no-store');
    try {
      res.status(200).json(await QtySetupService.save(req.user, req.body));
    } catch (err: any) {
      if (err instanceof HttpError) {
        res.status(err.statusCode).json(err.toJSON());
        return;
      }
      console.error('Qty Setup save error:', err);
      res.status(500).json({ message: 'Could not save Qty Setup.' });
    }
  }
}
