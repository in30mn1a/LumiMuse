'use client';

import { useCallback, useRef, useState } from 'react';
import { getErrorMessage } from '@/lib/http';
import { fetchModelList, type ModelListRequest } from '@/lib/model-list-client';

/** 模型列表的「列表 / 加载中 / 报错」状态。只认最后一次请求，较早请求的结果会被丢弃。 */
export function useModelList() {
  const [models, setModels] = useState<string[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const requestRef = useRef(0);

  /** 拉取列表；失败时保留已有列表，只更新报错。 */
  const load = useCallback(async (request: ModelListRequest) => {
    const requestId = ++requestRef.current;
    setLoading(true);
    setError(null);
    try {
      const result = await fetchModelList(request);
      if (requestId !== requestRef.current) return;
      setModels(result.models);
      setError(result.error);
    } catch (err) {
      if (requestId === requestRef.current) setError(getErrorMessage(err));
    } finally {
      if (requestId === requestRef.current) setLoading(false);
    }
  }, []);

  /** 换接口或凭证时清空列表，并作废还在途的请求。 */
  const reset = useCallback((nextError: string | null = null) => {
    requestRef.current += 1;
    setModels([]);
    setLoading(false);
    setError(nextError);
  }, []);

  return { models, loading, error, load, reset };
}
