'use client';

import { useState } from 'react';
import useSWR from 'swr';

import { ActionList, Pager } from '@/components/admin/parts';
import type { StaffAction } from '@/components/admin/types';
import { Clock } from '@/components/icons';
import { Empty, Skeleton } from '@/components/ui';
import { fetcher } from '@/lib/api';

export default function ActivityPage() {
  const [page, setPage] = useState(1);
  const { data } = useSWR<{ actions: StaffAction[]; total: number; page: number; pageSize: number }>(`/v1/admin/activity?page=${page}`, fetcher, { keepPreviousData: true });
  return (
    <div className="stack">
      <div className="page-head adm-head"><div><h1>Activity</h1><p className="lead">Every change made by Fortis staff, who made it and why.</p></div></div>
      <section className="card">
        {!data ? <div className="card-pad"><Skeleton h={200} /></div> : data.actions.length ? <ActionList actions={data.actions} showCustomer /> : <Empty icon={<Clock />} title="Nothing yet" text="Changes to customers, plans and staff are listed here." />}
        {data ? <div className="adm-foot end"><Pager page={data.page} pageSize={data.pageSize} total={data.total} onPage={setPage} /></div> : null}
      </section>
    </div>
  );
}
