import { Injectable, NotFoundException } from '@nestjs/common';
import { ListJobsDto } from './dto/list-jobs.dto';
import { JobsRepository } from './jobs.repository';
import {
  jobFreshness,
  lastSeenAge,
  lastSeenLabel,
} from '../../common/job-freshness';

@Injectable()
export class JobsService {
  constructor(private readonly jobs: JobsRepository) {}

  async list(filters: ListJobsDto) {
    const [items, total] = await this.jobs.list(filters);
    return { items, total, page: filters.page, limit: filters.limit };
  }

  async get(id: string) {
    const job = await this.jobs.findById(id);
    if (!job) throw new NotFoundException('Job not found');
    // Every job stays reachable here, whatever its freshness; the page can show
    // "Unverified, last seen 5 days ago" instead of implying it is open.
    const now = new Date();
    return {
      ...job,
      freshness: jobFreshness(job, now),
      lastSeenLabel: lastSeenLabel(job.lastSeenAt, now),
      lastSeenClockSkew: lastSeenAge(job.lastSeenAt, now).clockSkew,
    };
  }
}
