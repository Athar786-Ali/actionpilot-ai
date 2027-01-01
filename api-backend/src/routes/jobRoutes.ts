import { Router } from 'express';
import { createJob, getJobById, submitOtp, cancelJob } from '../controllers/jobController';

const router = Router();

router.post('/', createJob);
router.get('/:id', getJobById);
router.post('/:id/submit-otp', submitOtp);
router.post('/:id/cancel', cancelJob);

export default router;
