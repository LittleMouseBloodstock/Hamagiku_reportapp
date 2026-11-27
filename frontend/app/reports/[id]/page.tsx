'use client';
import { useEffect, useState, useCallback, useRef, useMemo } from 'react';
export const runtime = 'edge';
import { useParams, useRouter, useSearchParams } from 'next/navigation';
import ReportTemplate, { ReportData } from '@/components/ReportTemplate';
import DepartureReportTemplate, { DepartureReportData } from '@/components/DepartureReportTemplate';
import StatusReportTemplate, { StatusReportData } from '@/components/StatusReportTemplate';
import { fillMissingDepartureTranslations, getDepartureTranslationRequests } from '@/lib/departure-report';
import { DEPARTURE_CLOSING_MESSAGE_VERSION, DEFAULT_DEPARTURE_CLOSING_MESSAGE } from '@/lib/departure-report-content';
import { ArrowLeft, Save, Printer, Check, UploadCloud, Send, ShieldCheck, AlertCircle } from 'lucide-react';
import Link from 'next/link';
import LanguageToggle from '@/components/LanguageToggle';
import { useAuth } from '@/contexts/AuthContext';
import { supabase } from '@/lib/supabase';
import { waitForPrintReady } from '@/lib/print-readiness';

type ReportKind = 'monthly' | 'departure' | 'status';
type EditorData = ReportData | DepartureReportData | StatusReportData;

const stripDraftImagePayload = <T extends EditorData>(data: T): T => {
    if (!data || typeof data !== 'object') return data;
    const next = { ...data } as T & { mainPhoto?: string; originalPhoto?: string | null };
    if ('mainPhoto' in next && typeof next.mainPhoto === 'string' && next.mainPhoto.startsWith('data:')) {
        next.mainPhoto = '';
    }
    if ('originalPhoto' in next && typeof next.originalPhoto === 'string' && next.originalPhoto.startsWith('data:')) {
        next.originalPhoto = '';
    }
    return next;
};

const isReportSelectableHorse = (horse: { horse_status?: string | null }) => !['Retired', 'Sold'].includes(horse.horse_status || '');

const resolvePedigreeFields = (
    horse?: { sire?: string | null; sire_en?: string | null; dam?: string | null; dam_en?: string | null } | null,
    source?: { sire?: string | null; sireJp?: string | null; sireEn?: string | null; dam?: string | null; damJp?: string | null; damEn?: string | null } | null
) => ({
    // レポート・下書きの入力済み表記を保持し、未入力の欄だけ馬情報から補完する。
    sire: source?.sireJp || source?.sire || horse?.sire || '',
    sireJp: source?.sireJp || source?.sire || horse?.sire || '',
    sireEn: source?.sireEn || horse?.sire_en || '',
    dam: source?.damJp || source?.dam || horse?.dam || '',
    damJp: source?.damJp || source?.dam || horse?.dam || '',
    damEn: source?.damEn || horse?.dam_en || '',
});

const resolveBilingualNote = (value?: string | null) => {
    const text = String(value || '').trim();
    if (!text) return { jp: '', en: '' };
    const hasJapanese = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff]/u.test(text);
    const hasEnglish = /[A-Za-z]/.test(text);
    return hasEnglish && !hasJapanese ? { jp: '', en: text } : { jp: text, en: '' };
};

export default function ReportEditor() {
    const { id } = useParams();
    const router = useRouter();
    const searchParams = useSearchParams();
    const isNew = id === 'new';
    const isPrintView = searchParams?.get('print') === '1';
    const isAutoPrintView = searchParams?.get('autoprint') === '1';
    const printLogoParam = searchParams?.get('logo');

    const [loading, setLoading] = useState(true);
    const [saving, setSaving] = useState(false);
    const [saveStage, setSaveStage] = useState<'idle' | 'translating' | 'saving'>('idle');
    const [lastSaved, setLastSaved] = useState<Date | null>(null);
    const [reviewStatus, setReviewStatus] = useState<string>('draft');
    const [isDirty, setIsDirty] = useState(false);
    const [reportType, setReportType] = useState<ReportKind>('monthly');
    const [draftPromptedKey, setDraftPromptedKey] = useState<string | null>(null);
    const [autosaveStatus, setAutosaveStatus] = useState<string>('');
    const [autosaveStamp, setAutosaveStamp] = useState<number>(0);
    const [printOverride, setPrintOverride] = useState(false);

    // Initial Data for Template
    const [initialData, setInitialData] = useState<Partial<EditorData>>({});
    const [horseId, setHorseId] = useState<string | null>(null);

    // Horse Selection (for New Reports)
    const [showHorseSelector, setShowHorseSelector] = useState(false);
    const [horses, setHorses] = useState<{ id: string, name: string, name_en: string, horse_status?: string | null }[]>([]);

    // Current Data (Synced from Child)
    const reportDataRef = useRef<EditorData | null>(null);
    const suppressDirtyRef = useRef(false);
    const autosaveTimerRef = useRef<number | null>(null);
    const remoteAutosaveTimerRef = useRef<number | null>(null);
    const lastRemoteSaveRef = useRef<number>(0);
    const weightHistoryRequestRef = useRef(0);
    const weightHistoryRefreshRef = useRef<Promise<void> | null>(null);

    const { user, session } = useAuth(); // Add useAuth
    const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
    const supabaseAnonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;

    const getRestHeaders = () => {
        if (!supabaseUrl || !supabaseAnonKey || !session?.access_token) {
            throw new Error('Missing env vars or access token for REST');
        }
        return {
            'apikey': supabaseAnonKey,
            'Authorization': `Bearer ${session.access_token}`,
            'Content-Type': 'application/json',
            'Prefer': 'return=representation'
        };
    };

    const getRestHeadersFromToken = (token: string, prefer: string = 'return=representation') => {
        if (!supabaseUrl || !supabaseAnonKey || !token) {
            throw new Error('Missing env vars or access token for REST');
        }
        return {
            'apikey': supabaseAnonKey,
            'Authorization': `Bearer ${token}`,
            'Content-Type': 'application/json',
            'Prefer': prefer
        };
    };

    const draftKey = useMemo(() => {
        const safeId = typeof id === 'string' ? id : Array.isArray(id) ? id[0] : 'unknown';
        const horsePart = horseId || 'no-horse';
        return `report-draft:${safeId}:${horsePart}:${reportType}`;
    }, [id, horseId, reportType]);

    const displayData = useMemo(() => {
        if (!isPrintView && !printOverride) return initialData;
        const showLogo = printLogoParam === null
            ? initialData.showLogo
            : printLogoParam === '1';
        return {
            ...initialData,
            outputMode: 'print',
            showLogo
        } as Partial<EditorData>;
    }, [initialData, isPrintView, printOverride, printLogoParam]);

    const getDraftHeaders = () => {
        if (!supabaseUrl || !supabaseAnonKey || !session?.access_token) {
            throw new Error('Missing env vars or access token for REST');
        }
        return {
            'apikey': supabaseAnonKey,
            'Authorization': `Bearer ${session.access_token}`,
            'Content-Type': 'application/json',
            'Prefer': 'return=representation,resolution=merge-duplicates'
        };
    };

    const refreshAccessToken = useCallback(async () => {
        const { data, error } = await supabase.auth.refreshSession();
        if (error || !data.session?.access_token) {
            throw error || new Error('Failed to refresh session');
        }
        return data.session.access_token;
    }, []);

    const fetchRestWithRetry = useCallback(async (
        url: string,
        init: RequestInit = {},
        prefer: string = 'return=representation'
    ) => {
        const execute = async (token: string) => fetch(url, {
            ...init,
            headers: {
                ...getRestHeadersFromToken(token, prefer),
                ...(init.headers || {})
            }
        });

        if (!session?.access_token) {
            throw new Error('Missing access token for REST');
        }

        let response = await execute(session.access_token);
        if (response.status !== 401) {
            return response;
        }

        const refreshedToken = await refreshAccessToken();
        response = await execute(refreshedToken);
        return response;
    }, [session?.access_token, refreshAccessToken]);

    const fetchRemoteDraft = async () => {
        if (!session?.access_token) return null;
        if (!horseId && id === 'new') return null;
        const res = await fetchRestWithRetry(
            `${supabaseUrl}/rest/v1/report_drafts?draft_key=eq.${encodeURIComponent(draftKey)}`,
            {},
            'return=representation,resolution=merge-duplicates'
        );
        if (!res.ok) return null;
        const data = await res.json();
        return data?.[0] ?? null;
    };

    const saveRemoteDraft = async () => {
        if (!session?.access_token) return;
        if (!reportDataRef.current) return;
        if (!horseId && id === 'new') return;
        if (saving) return;
        const draftData = stripDraftImagePayload(reportDataRef.current);
        const payload = {
            draft_key: draftKey,
            report_id: id !== 'new' ? id : null,
            horse_id: horseId || null,
            report_type: reportType,
            data: draftData,
            updated_at: new Date().toISOString()
        };
        const res = await fetchRestWithRetry(`${supabaseUrl}/rest/v1/report_drafts?on_conflict=draft_key`, {
            method: 'POST',
            body: JSON.stringify(payload)
        }, 'return=representation,resolution=merge-duplicates');
        if (!res.ok) {
            const text = await res.text();
            console.warn('Remote draft save failed:', text);
        } else {
            lastRemoteSaveRef.current = Date.now();
            setAutosaveStatus('Saved to server');
            setAutosaveStamp(Date.now());
        }
    };

    const deleteRemoteDraft = async () => {
        if (!session?.access_token) return;
        if (!draftKey) return;
        await fetchRestWithRetry(`${supabaseUrl}/rest/v1/report_drafts?draft_key=eq.${encodeURIComponent(draftKey)}`, {
            method: 'DELETE'
        }, 'return=representation,resolution=merge-duplicates');
    };

    const fetchCareRecords = async (targetHorseId: string): Promise<CareRecord[]> => {
        if (!session?.access_token || !targetHorseId) return [];
        try {
            const res = await fetchRestWithRetry(
                `${supabaseUrl}/rest/v1/report_drafts?draft_key=eq.${encodeURIComponent(`care-records:${targetHorseId}`)}&select=data`,
                {},
                'return=representation,resolution=merge-duplicates'
            );
            if (!res.ok) return [];
            const rows = await res.json();
            const records = rows?.[0]?.data?.records;
            return Array.isArray(records) ? records : [];
        } catch {
            return [];
        }
    };

    const restGet = async (path: string) => {
        const res = await fetchRestWithRetry(`${supabaseUrl}/rest/v1/${path}`);
        if (!res.ok) {
            const text = await res.text();
            throw new Error(`REST GET failed: ${res.status} ${text}`);
        }
        return res.json();
    };

    const calculateHorseAge = (birthDate?: string | null) => {
        if (!birthDate) return null;
        const year = new Date(birthDate).getFullYear();
        if (Number.isNaN(year)) return null;
        return new Date().getFullYear() - year;
    };

    const formatSexAge = (sex?: string | null, birthDate?: string | null, lang: 'ja' | 'en' = 'ja') => {
        const map: Record<string, { ja: string; en: string }> = {
            Colt: { ja: '牡', en: 'Colt' },
            Filly: { ja: '牝', en: 'Filly' },
            Gelding: { ja: 'セン', en: 'Gelding' },
            Mare: { ja: '繁殖', en: 'Mare' },
            Stallion: { ja: '種牡馬', en: 'Stallion' }
        };
        const sexLabel = sex && map[sex] ? map[sex][lang] : '';
        const age = calculateHorseAge(birthDate);
        const ageLabel = age !== null ? (lang === 'ja' ? `${age}歳` : `${age}yo`) : '';
        if (!sexLabel && !ageLabel) return '';
        if (lang === 'ja') return `${sexLabel}${ageLabel}`;
        return `${sexLabel}${ageLabel ? ` ${ageLabel}` : ''}`.trim();
    };

    const resolveOutputMode = (clientMode?: string | null, trainerMode?: string | null): 'pdf' | 'print' => {
        const normalize = (mode?: string | null) => (mode === 'print' ? 'print' : 'pdf');
        if (clientMode) return normalize(clientMode);
        if (trainerMode) return normalize(trainerMode);
        return 'pdf';
    };

    const fetchLatestWeightEntry = async (horseId: string) => {
        try {
            const data = await restGet(`horse_weights?horse_id=eq.${horseId}&select=weight,measured_at&order=measured_at.desc&limit=1`);
            return data?.[0] ?? null;
        } catch {
            return null;
        }
    };

    const fetchLatestMonthlyReport = async (horseId: string) => {
        try {
            const data = await restGet(`reports?horse_id=eq.${horseId}&select=weight,metrics_json,created_at,title&order=created_at.desc&limit=5`);
            const monthly = (data || []).find((r: { metrics_json?: { reportType?: string } }) => {
                return r?.metrics_json?.reportType !== 'departure' && r?.metrics_json?.reportType !== 'status';
            });
            return monthly ?? null;
        } catch {
            return null;
        }
    };

    type WeightHistoryPoint = {
        label: string;
        value: number;
        monthKey?: string;
        measuredAt?: string;
    };

    type CareRecord = {
        id: string;
        date: string;
        note: string;
        noteJp?: string;
        noteEn?: string;
        reportMode: 'none' | 'body' | 'appendix';
        imageUrls?: string[];
    };

    const mergeCareRecords = (snapshotRecords: CareRecord[], latestRecords: CareRecord[]) => {
        const latestById = new Map(latestRecords.map((record) => [record.id, record]));
        const merged = snapshotRecords.map((record) => {
            const latest = latestById.get(record.id);
            if (!latest) return record;
            latestById.delete(record.id);
            return {
                ...record,
                date: latest.date || record.date,
                note: latest.note || record.note,
                noteJp: latest.noteJp || record.noteJp,
                noteEn: latest.noteEn || record.noteEn,
                reportMode: latest.reportMode !== 'none' ? latest.reportMode : record.reportMode,
                imageUrls: latest.imageUrls?.length ? latest.imageUrls : record.imageUrls
            };
        });
        return [...merged, ...Array.from(latestById.values())];
    };

    const mergeDraftCareRecords = (
        draftData: EditorData | null | undefined,
        latestRecords: CareRecord[],
        draftType?: ReportKind | null
    ) => {
        if (!draftData) return draftData;
        if (draftType !== 'monthly') return draftData;

        const monthlyDraft = draftData as ReportData;
        const snapshotRecords = Array.isArray(monthlyDraft.careRecords) ? monthlyDraft.careRecords : [];
        return {
            ...monthlyDraft,
            careRecords: snapshotRecords.length
                ? mergeCareRecords(snapshotRecords, latestRecords)
                : latestRecords
        } as ReportData;
    };

    const mergeLatestHorsePedigree = useCallback(async (
        draftData: EditorData | null | undefined,
        draftType?: ReportKind | null
    ) => {
        if (!draftData || !horseId) return draftData;
        try {
            const horseArr = await restGet(`horses?id=eq.${horseId}&select=sire,sire_en,dam,dam_en`);
            const horse = horseArr?.[0];
            const pedigree = resolvePedigreeFields(horse, draftData);
            if (draftType === 'departure' || draftType === 'status') {
                const depDraft = draftData as DepartureReportData;
                return {
                    ...depDraft,
                    sireJp: pedigree.sireJp,
                    sireEn: pedigree.sireEn,
                    damJp: pedigree.damJp,
                    damEn: pedigree.damEn
                };
            }
            const monthlyDraft = draftData as ReportData;
            return {
                ...monthlyDraft,
                sire: pedigree.sire,
                sireJp: pedigree.sireJp,
                sireEn: pedigree.sireEn,
                dam: pedigree.dam,
                damJp: pedigree.damJp,
                damEn: pedigree.damEn
            };
        } catch {
            return draftData;
        }
    }, [horseId, session?.access_token]);

    const getMonthInfo = (value?: string | null) => {
        if (!value) return null;
        const parts = value.replace(/-/g, '.').split('.');
        if (parts.length >= 2) {
            const year = parseInt(parts[0], 10);
            const month = parseInt(parts[1], 10);
            if (!Number.isNaN(year) && !Number.isNaN(month) && month >= 1 && month <= 12) {
                return {
                    monthKey: `${year}-${String(month).padStart(2, '0')}`,
                    label: `${month}月`
                };
            }
        }
        const date = new Date(value);
        if (!Number.isNaN(date.getTime())) {
            const year = date.getFullYear();
            const month = date.getMonth() + 1;
            return {
                monthKey: `${year}-${String(month).padStart(2, '0')}`,
                label: `${month}月`
            };
        }
        return null;
    };

    const buildWeightHistoryFromWeights = (weights: { measured_at: string; weight: number | null }[]) => {
        return weights?.map((r): WeightHistoryPoint | null => {
            const monthInfo = getMonthInfo(r.measured_at);
            const measuredAt = new Date(r.measured_at);
            if (!monthInfo || Number.isNaN(measuredAt.getTime()) || !(r.weight && r.weight > 0)) return null;
            return {
                label: `${String(measuredAt.getMonth() + 1).padStart(2, '0')}/${String(measuredAt.getDate()).padStart(2, '0')}`,
                value: r.weight,
                measuredAt: r.measured_at
            };
        }).filter((item: WeightHistoryPoint | null): item is WeightHistoryPoint => item !== null)
            .sort((a, b) => new Date(a.measuredAt || 0).getTime() - new Date(b.measuredAt || 0).getTime()) || [];
    };

    const getWeightHistoryCutoffDate = (reportDate?: string | null) => {
        const now = new Date();
        const formatDate = (date: Date) => `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
        const raw = String(reportDate || '').trim();
        const match = raw.match(/^(\d{4})[.-](\d{2})(?:[.-](\d{2}))?/);
        const englishMatch = raw.match(/^(\d{2})\/(\d{4})$/);
        const monthNameMatch = raw.match(/^(January|February|March|April|May|June|July|August|September|October|November|December)\s+(\d{4})$/i);
        const monthNames = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december'];
        const year = match ? Number(match[1]) : englishMatch ? Number(englishMatch[2]) : monthNameMatch ? Number(monthNameMatch[2]) : 0;
        const month = match ? Number(match[2]) : englishMatch ? Number(englishMatch[1]) : monthNameMatch ? monthNames.indexOf(monthNameMatch[1].toLowerCase()) + 1 : 0;
        const day = match?.[3] ? Number(match[3]) : null;
        if (!year || !month || month < 1 || month > 12) return formatDate(now);
        if (day && day >= 1 && day <= new Date(year, month, 0).getDate()) {
            return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
        }
        if (year === now.getFullYear() && month === now.getMonth() + 1) {
            return formatDate(now);
        }
        return formatDate(new Date(year, month, 0));
    };

    const getWeightHistoryPath = (horseId: string, reportDate?: string | null) => {
        const cutoff = getWeightHistoryCutoffDate(reportDate);
        return `horse_weights?horse_id=eq.${horseId}&measured_at=lte.${cutoff}&weight=gt.0&select=measured_at,weight&order=measured_at.desc&limit=6`;
    };

    const fetchWeightHistoryForReport = async (targetHorseId: string, reportDate?: string | null) => {
        const rows = await restGet(getWeightHistoryPath(targetHorseId, reportDate)) as { measured_at: string; weight: number | null }[];
        return buildWeightHistoryFromWeights(rows || []);
    };

    const mergeWeightHistory = (
        base: WeightHistoryPoint[],
        override?: WeightHistoryPoint[],
        reportMonthKey?: string | null,
        latestWeightValue?: number | null
    ) => {
        void override;
        void reportMonthKey;
        void latestWeightValue;
        return base.filter((item) => item && item.label && item.value > 0).slice(-6);
    };

    useEffect(() => {
        if (!id || !user) return; // Wait for user
        if (isDirty) return; // Don't overwrite while editing

        let isMounted = true;
        const fetchReportData = async (retryCount = 0) => {
            try {
                if (isNew) {
                    // Determine horseId from URL params (if linked from Horse Detail)
                    const params = new URLSearchParams(window.location.search);
                    const paramHorseId = params.get('horseId');
                    const reportTypeParam = params.get('reportType');
                    const nextReportType: ReportKind = reportTypeParam === 'departure'
                        ? 'departure'
                        : reportTypeParam === 'status'
                            ? 'status'
                            : 'monthly';
                    if (isMounted) setReportType(nextReportType);
                    const defaultDate = new Date().toISOString().slice(0, 7).replace('-', '.'); // yyyy.MM

                    if (paramHorseId) {
                        if (isMounted) setHorseId(paramHorseId);
                        // Fetch horse details to prepopulate
                        const horseArr = await restGet(`horses?id=eq.${paramHorseId}&select=*,clients(name,name_en,report_output_mode),trainers(trainer_name,trainer_name_en,trainer_location,trainer_location_en,report_output_mode)`);
                        const horse = horseArr?.[0];

                        // レポート基準日以前の実測値を直近6件取得する。
                        const weights = await restGet(getWeightHistoryPath(paramHorseId, defaultDate));

                        const latestWeightEntry = await fetchLatestWeightEntry(paramHorseId);
                        const latestMonthlyReport = await fetchLatestMonthlyReport(paramHorseId);
                        const careRecords = await fetchCareRecords(paramHorseId);

                        const weightHistoryFromWeights = buildWeightHistoryFromWeights(weights || []);

                    if (isMounted) {
                        const latestWeightValue = latestWeightEntry?.weight ?? latestMonthlyReport?.weight ?? null;
                        const latestWeightDate = latestWeightEntry?.measured_at || '';
                        const latestHistory = latestMonthlyReport?.metrics_json?.weightHistory;
                        const weightHistory = mergeWeightHistory(
                            weightHistoryFromWeights,
                            Array.isArray(latestHistory) ? latestHistory : [],
                            defaultDate,
                            latestWeightValue
                        );

                        if (nextReportType === 'status') {
                            const pedigree = resolvePedigreeFields(horse);
                            const defaultOutputMode = resolveOutputMode(horse?.clients?.report_output_mode, horse?.trainers?.report_output_mode);
                            setInitialData({
                                reportDate: new Date().toISOString().slice(0, 10),
                                horseNameJp: horse?.name || '',
                                horseNameEn: horse?.name_en || '',
                                sireJp: pedigree.sireJp,
                                sireEn: pedigree.sireEn,
                                damJp: pedigree.damJp,
                                damEn: pedigree.damEn,
                                ownerName: horse?.clients?.name || '',
                                ownerNameEn: horse?.clients?.name_en || horse?.clients?.name || '',
                                trainerNameJp: horse?.trainers?.trainer_name || '',
                                trainerNameEn: horse?.trainers?.trainer_name_en || '',
                                weight: latestWeightValue !== null ? `${latestWeightValue}kg` : '',
                                weightDate: latestWeightDate || '',
                                sourceNotes: '',
                                reportJp: '',
                                reportEn: '',
                                assessmentJp: '', assessmentEn: '',
                                managementJp: [horse?.last_farrier_note, horse?.last_worming_note].filter(Boolean).join(' / '),
                                managementEn: '',
                                nextStepsJp: '', nextStepsEn: '',
                                commentJp: '', commentEn: '',
                                outputMode: defaultOutputMode,
                                showLogo: defaultOutputMode !== 'print'
                            } as Partial<StatusReportData>);
                        } else if (nextReportType === 'departure') {
                            const pedigree = resolvePedigreeFields(horse);
                            const farrierNote = resolveBilingualNote(horse?.last_farrier_note);
                            const wormingNote = resolveBilingualNote(horse?.last_worming_note);
                            const defaultOutputMode = resolveOutputMode(horse?.clients?.report_output_mode, horse?.trainers?.report_output_mode);
                            setInitialData({
                                reportDate: new Date().toISOString().slice(0, 10),
                                horseNameJp: horse?.name || '',
                                horseNameEn: horse?.name_en || '',
                                sexAgeJp: formatSexAge(horse?.sex, horse?.birth_date, 'ja'),
                                sexAgeEn: formatSexAge(horse?.sex, horse?.birth_date, 'en'),
                                sireJp: pedigree.sireJp,
                                sireEn: pedigree.sireEn,
                                damJp: pedigree.damJp,
                                damEn: pedigree.damEn,
                                ownerName: horse?.clients?.name || '',
                                ownerNameEn: horse?.clients?.name_en || horse?.clients?.name || '',
                                trainerNameJp: horse?.trainers?.trainer_name || '',
                                trainerNameEn: horse?.trainers?.trainer_name_en || '',
                                weight: latestWeightValue !== null ? `${latestWeightValue}kg` : '',
                                weightDate: latestWeightDate || '',
                                farrierJp: farrierNote.jp,
                                farrierEn: farrierNote.en,
                                farrierDate: horse?.last_farrier_date || '',
                                wormingJp: wormingNote.jp,
                                wormingEn: wormingNote.en,
                                wormingDate: horse?.last_worming_date || '',
                                feedingJp: '',
                                feedingEn: '',
                                exerciseJp: '',
                                exerciseEn: '',
                                commentJp: '',
                                commentEn: '',
                                outputMode: defaultOutputMode,
                                showLogo: defaultOutputMode !== 'print'
                            });
                        } else {
                            const pedigree = resolvePedigreeFields(horse);
                            setInitialData({
                                reportDate: defaultDate,
                                horseNameJp: horse?.name || '',
                                horseNameEn: horse?.name_en || '',
                                sire: pedigree.sire,
                                sireEn: pedigree.sireEn,
                                sireJp: pedigree.sireJp,
                                dam: pedigree.dam,
                                damEn: pedigree.damEn,
                                damJp: pedigree.damJp,
                                ownerName: horse?.clients?.name || '',
                                ownerNameEn: horse?.clients?.name_en || horse?.clients?.name || '',
                                trainerNameJp: horse?.trainers?.trainer_name || '',
                                trainerNameEn: horse?.trainers?.trainer_name_en || '',
                                trainerLocation: horse?.trainers?.trainer_location || '',
                                birthDate: horse?.birth_date || '',
                                age: calculateHorseAge(horse?.birth_date),
                                sex: horse?.sex || '',
                                outputMode: resolveOutputMode(horse?.clients?.report_output_mode, horse?.trainers?.report_output_mode),
                                showLogo: resolveOutputMode(horse?.clients?.report_output_mode, horse?.trainers?.report_output_mode) !== 'print',
                                mainPhoto: '',
                                originalPhoto: '',
                                statusEn: 'Training', statusJp: '調整中',
                                weight: latestWeightValue !== null ? `${latestWeightValue} kg` : '',
                                targetEn: '', targetJp: '',
                                commentEn: '', commentJp: '',
                                careRecords,
                                weightHistory: weightHistory,
                                weightHistoryFromMeasurements: true
                            });
                        }
                        setLoading(false);
                        }
                    } else {
                        // No horse selected, fetch list and show selector
                        const allHorses = await restGet('horses?select=id,name,name_en,horse_status&order=name');
                        if (isMounted) {
                            if (allHorses) setHorses(allHorses.filter(isReportSelectableHorse));
                            setShowHorseSelector(true);
                            setLoading(false);
                        }
                    }
                    return;
                }

                // Existing Report Logic
                const reportArr = await restGet(`reports?id=eq.${id}&select=*`);
                const report = reportArr?.[0];
                if (!report) throw new Error("Report not found");

                // Fetch Horse Data
                const horseArr = await restGet(`horses?id=eq.${report.horse_id}&select=*,clients(name,name_en,report_output_mode),trainers(trainer_name,trainer_name_en,trainer_location,trainer_location_en,report_output_mode)`);
                const horse = horseArr?.[0];
                const careRecords = await fetchCareRecords(report.horse_id);
                const weights = await restGet(getWeightHistoryPath(report.horse_id, report.title || report.created_at));
                const weightHistoryFromWeights = buildWeightHistoryFromWeights(weights || []);

                if (isMounted) {
                    setHorseId(report.horse_id);

                    // Parse metrics_json for extra fields
                    const metrics = report.metrics_json || {};
                    const reportTypeFromMetrics: ReportKind = metrics.reportType === 'departure'
                        ? 'departure'
                        : metrics.reportType === 'status'
                            ? 'status'
                            : 'monthly';
                    setReportType(reportTypeFromMetrics);

                    // Map DB to ReportData
                    if (reportTypeFromMetrics === 'status') {
                        const pedigree = resolvePedigreeFields(horse, metrics);
                        const resolvedMode = metrics.outputMode === 'print' || metrics.outputMode === 'pdf'
                            ? metrics.outputMode
                            : resolveOutputMode(horse?.clients?.report_output_mode, horse?.trainers?.report_output_mode);
                        setInitialData({
                            reportDate: report.title || new Date(report.created_at).toISOString().slice(0, 10),
                            horseNameJp: metrics.horseNameJp || horse?.name || '',
                            horseNameEn: metrics.horseNameEn || horse?.name_en || '',
                            ownerName: metrics.ownerName || horse?.clients?.name || '',
                            ownerNameEn: metrics.ownerNameEn || horse?.clients?.name_en || metrics.ownerName || horse?.clients?.name || '',
                            trainerNameJp: metrics.trainerNameJp || horse?.trainers?.trainer_name || '',
                            trainerNameEn: metrics.trainerNameEn || horse?.trainers?.trainer_name_en || '',
                            sireJp: pedigree.sireJp,
                            sireEn: pedigree.sireEn,
                            damJp: pedigree.damJp,
                            damEn: pedigree.damEn,
                            weight: report.weight ? `${report.weight}kg` : '',
                            weightDate: metrics.weightDate || '',
                            sourceNotes: metrics.sourceNotes || '',
                            reportJp: metrics.reportJp || '',
                            reportEn: metrics.reportEn || '',
                            assessmentJp: metrics.assessmentJp || '', assessmentEn: metrics.assessmentEn || '',
                            managementJp: metrics.managementJp || '', managementEn: metrics.managementEn || '',
                            nextStepsJp: metrics.nextStepsJp || '', nextStepsEn: metrics.nextStepsEn || '',
                            commentJp: metrics.commentJp || (!metrics.reportJp ? report.body : '') || '',
                            commentEn: metrics.commentEn || '',
                            outputMode: resolvedMode,
                            showLogo: typeof metrics.showLogo === 'boolean' ? metrics.showLogo : resolvedMode !== 'print'
                        } as Partial<StatusReportData>);
                    } else if (reportTypeFromMetrics === 'departure') {
                        const pedigree = resolvePedigreeFields(horse, metrics);
                        const defaultOutputMode = resolveOutputMode(horse?.clients?.report_output_mode, horse?.trainers?.report_output_mode);
                        const metricsOutputMode = metrics.outputMode === 'print' || metrics.outputMode === 'pdf'
                            ? metrics.outputMode
                            : defaultOutputMode;
                        const metricsShowLogo = typeof metrics.showLogo === 'boolean'
                            ? metrics.showLogo
                            : metricsOutputMode !== 'print';
                        setInitialData({
                            reportDate: report.title || new Date(report.created_at).toISOString().slice(0, 10),
                            horseNameJp: metrics.horseNameJp || horse?.name || '',
                            horseNameEn: metrics.horseNameEn || horse?.name_en || '',
                            sexAgeJp: metrics.sexAgeJp || formatSexAge(horse?.sex, horse?.birth_date, 'ja'),
                            sexAgeEn: metrics.sexAgeEn || formatSexAge(horse?.sex, horse?.birth_date, 'en'),
                            sireJp: pedigree.sireJp,
                            sireEn: pedigree.sireEn,
                            damJp: pedigree.damJp,
                            damEn: pedigree.damEn,
                            ownerName: metrics.ownerName || horse?.clients?.name || '',
                            ownerNameEn: metrics.ownerNameEn || horse?.clients?.name_en || metrics.ownerName || horse?.clients?.name || '',
                            trainerNameJp: metrics.trainerNameJp || horse?.trainers?.trainer_name || '',
                            trainerNameEn: metrics.trainerNameEn || horse?.trainers?.trainer_name_en || '',
                            weight: report.weight ? `${report.weight}kg` : '',
                            weightDate: metrics.weightDate || '',
                            farrierJp: metrics.farrierJp || '',
                            farrierEn: metrics.farrierEn || '',
                            farrierDate: metrics.farrierDate || '',
                            wormingJp: metrics.wormingJp || '',
                            wormingEn: metrics.wormingEn || '',
                            wormingDate: metrics.wormingDate || '',
                            feedingJp: metrics.feedingJp || '',
                            feedingEn: metrics.feedingEn || '',
                            exerciseJp: metrics.exerciseJp || '',
                            exerciseEn: metrics.exerciseEn || '',
                            commentJp: report.body || metrics.commentJp || '',
                            commentEn: metrics.commentEn || '',
                            closingMessageJp: metrics.closingMessageJp || DEFAULT_DEPARTURE_CLOSING_MESSAGE.jp,
                            closingMessageEn: metrics.closingMessageEn || DEFAULT_DEPARTURE_CLOSING_MESSAGE.en,
                            closingMessageVersion: metrics.closingMessageVersion || DEPARTURE_CLOSING_MESSAGE_VERSION,
                            outputMode: metricsOutputMode,
                            showLogo: metricsShowLogo
                        });
                    } else {
                        const pedigree = resolvePedigreeFields(horse, metrics);
                        const resolvedMode = resolveOutputMode(horse?.clients?.report_output_mode, horse?.trainers?.report_output_mode);
                        const reportMonthKey = report.title || report.created_at;
                        const baseHistory = Array.isArray(metrics.weightHistory) ? metrics.weightHistory : [];
                        const mergedHistory = mergeWeightHistory(
                            weightHistoryFromWeights,
                            baseHistory,
                            reportMonthKey,
                            report.weight ?? null
                        );
                        const showLogo = metrics.showLogo ?? (resolvedMode !== 'print');
                        setInitialData({
                            reportDate: report.title || new Date(report.created_at).toISOString().slice(0, 7).replace('-', '.'),
                            horseNameJp: metrics.horseNameJp || horse?.name || '',
                            horseNameEn: metrics.horseNameEn || horse?.name_en || '',
                            sire: pedigree.sire,
                            sireEn: pedigree.sireEn,
                            sireJp: pedigree.sireJp,
                            dam: pedigree.dam,
                            damEn: pedigree.damEn,
                            damJp: pedigree.damJp,
                            conditionJp: metrics.conditionJp || report.condition || '',
                            conditionEn: metrics.conditionEn || '',
                            ownerName: horse?.clients?.name || '',
                            ownerNameEn: horse?.clients?.name_en || horse?.clients?.name || '',
                            trainerNameJp: horse?.trainers?.trainer_name || '',
                            trainerNameEn: horse?.trainers?.trainer_name_en || '',
                            trainerLocation: horse?.trainers?.trainer_location || '',
                            trainerLocationEn: horse?.trainers?.trainer_location_en || '',
                            birthDate: horse?.birth_date || '',
                            age: calculateHorseAge(horse?.birth_date),
                            sex: metrics.sex || horse?.sex || '',
                            outputMode: resolvedMode,
                            showLogo: showLogo,

                            commentJp: report.body || '',
                            commentEn: metrics.commentEn || '',

                            weight: report.weight ? `${report.weight} kg` : '',

                            statusJp: report.status_training || '',
                            statusEn: metrics.statusEn || '',

                            targetJp: report.target || '',
                            targetEn: metrics.targetEn || '',

                            careRecords: Array.isArray(metrics.careRecordsSnapshot)
                                ? mergeCareRecords(metrics.careRecordsSnapshot as CareRecord[], careRecords)
                                : careRecords,
                            weightHistory: mergedHistory,
                            weightHistoryFromMeasurements: true,

                            mainPhoto: report.main_photo_url || '',
                            originalPhoto: report.main_photo_url || '',
                            logo: null
                        });
                    }

                        setReviewStatus(report.review_status || 'draft');
                        setIsDirty(false);
                        setLoading(false);
                    }
            } catch (error: any) { // eslint-disable-line @typescript-eslint/no-explicit-any
                const msg = String(error?.message || '');
                const isAbort = msg.includes('AbortError');
                if (isAbort && isMounted) {
                    console.warn('Report load aborted; switching to raw fetch fallback');
                } else {
                    console.error("Error loading report data:", error);
                }

                // Retry logic (skip supabase retry if AbortError)
                if (!isAbort && isMounted && retryCount < 2) {
                    console.log(`Retrying report load... (${retryCount + 1})`);
                    setTimeout(() => fetchReportData(retryCount + 1), 500);
                } else if (isMounted && session?.access_token) {
                    // FALLBACK: Raw Fetch
                    try {
                        console.warn('Attempting raw fetch fallback for report editor...');
                        const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
                        const anonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
                        if (!supabaseUrl || !anonKey) throw new Error('Missing env vars');

                        const headers = {
                            'apikey': anonKey,
                            'Authorization': `Bearer ${session.access_token}`
                        };

                        if (isNew) {
                            // New Report Fallback
                            const params = new URLSearchParams(window.location.search);
                            const paramHorseId = params.get('horseId');
                            const fallbackReportType: ReportKind = params.get('reportType') === 'status'
                                ? 'status'
                                : params.get('reportType') === 'departure'
                                    ? 'departure'
                                    : 'monthly';
                            setReportType(fallbackReportType);
                            const defaultDate = new Date().toISOString().slice(0, 7).replace('-', '.');

                            if (paramHorseId) {
                                if (isMounted) setHorseId(paramHorseId);
                                const [horseRes, reportsRes, latestReportRes] = await Promise.all([
                                    fetch(`${supabaseUrl}/rest/v1/horses?id=eq.${paramHorseId}&select=*,clients(name,name_en,report_output_mode),trainers(trainer_name,trainer_name_en,trainer_location,trainer_location_en,report_output_mode)`, { headers }),
                                    fetch(`${supabaseUrl}/rest/v1/${getWeightHistoryPath(paramHorseId, defaultDate)}`, { headers }),
                                    fetch(`${supabaseUrl}/rest/v1/reports?horse_id=eq.${paramHorseId}&select=weight,metrics_json,created_at,title&order=created_at.desc&limit=5`, { headers })
                                ]);

                                if (horseRes.ok && reportsRes.ok) {
                                    const hData = await horseRes.json();
                                    const rData = await reportsRes.json();
                                    const horse = hData[0];

                                    const weightUrl = `${supabaseUrl}/rest/v1/horse_weights?horse_id=eq.${paramHorseId}&select=weight,measured_at&order=measured_at.desc&limit=1`;
                                    const weightRes = await fetch(weightUrl, { headers });
                                    const weightData = weightRes.ok ? await weightRes.json() : [];
                                    const latestWeight = weightData?.[0]?.weight ?? null;

                                    const latestReportData = latestReportRes.ok ? await latestReportRes.json() : [];
                                    const latestMonthlyReport = (latestReportData || []).find((r: { metrics_json?: { reportType?: string } }) => {
                                        return r?.metrics_json?.reportType !== 'departure' && r?.metrics_json?.reportType !== 'status';
                                    });
                                    const latestHistory = latestMonthlyReport?.metrics_json?.weightHistory;
                                    const weightHistoryFromWeights = buildWeightHistoryFromWeights(rData || []);
                                    const weightHistory = mergeWeightHistory(
                                        weightHistoryFromWeights,
                                        Array.isArray(latestHistory) ? latestHistory : [],
                                        defaultDate,
                                        latestWeight ?? latestMonthlyReport?.weight
                                    );

                                    if (isMounted) {
                                        const pedigree = resolvePedigreeFields(horse);
                                        if (fallbackReportType === 'status') {
                                            const fallbackOutputMode = resolveOutputMode(horse?.clients?.report_output_mode, horse?.trainers?.report_output_mode);
                                            setInitialData({
                                                reportDate: new Date().toISOString().slice(0, 10),
                                                horseNameJp: horse?.name || '',
                                                horseNameEn: horse?.name_en || '',
                                                sireJp: pedigree.sireJp,
                                                sireEn: pedigree.sireEn,
                                                damJp: pedigree.damJp,
                                                damEn: pedigree.damEn,
                                                ownerName: horse?.clients?.name || '',
                                                ownerNameEn: horse?.clients?.name_en || horse?.clients?.name || '',
                                                trainerNameJp: horse?.trainers?.trainer_name || '',
                                                trainerNameEn: horse?.trainers?.trainer_name_en || '',
                                                weight: latestWeight !== null ? `${latestWeight}kg` : '',
                                                weightDate: weightData?.[0]?.measured_at || '',
                                                sourceNotes: '',
                                                reportJp: '',
                                                reportEn: '',
                                                assessmentJp: '',
                                                assessmentEn: '',
                                                managementJp: [horse?.last_farrier_note, horse?.last_worming_note].filter(Boolean).join(' / '),
                                                managementEn: '',
                                                nextStepsJp: '',
                                                nextStepsEn: '',
                                                commentJp: '',
                                                commentEn: '',
                                                outputMode: fallbackOutputMode,
                                                showLogo: fallbackOutputMode !== 'print',
                                            } as Partial<StatusReportData>);
                                        } else if (fallbackReportType === 'departure') {
                                            const farrierNote = resolveBilingualNote(horse?.last_farrier_note);
                                            const wormingNote = resolveBilingualNote(horse?.last_worming_note);
                                            const fallbackOutputMode = resolveOutputMode(horse?.clients?.report_output_mode, horse?.trainers?.report_output_mode);
                                            setInitialData({
                                                reportDate: new Date().toISOString().slice(0, 10),
                                                horseNameJp: horse?.name || '',
                                                horseNameEn: horse?.name_en || '',
                                                sexAgeJp: formatSexAge(horse?.sex, horse?.birth_date, 'ja'),
                                                sexAgeEn: formatSexAge(horse?.sex, horse?.birth_date, 'en'),
                                                sireJp: pedigree.sireJp,
                                                sireEn: pedigree.sireEn,
                                                damJp: pedigree.damJp,
                                                damEn: pedigree.damEn,
                                                ownerName: horse?.clients?.name || '',
                                                ownerNameEn: horse?.clients?.name_en || horse?.clients?.name || '',
                                                trainerNameJp: horse?.trainers?.trainer_name || '',
                                                trainerNameEn: horse?.trainers?.trainer_name_en || '',
                                                weight: latestWeight !== null ? `${latestWeight}kg` : '',
                                                weightDate: weightData?.[0]?.measured_at || '',
                                                farrierJp: farrierNote.jp,
                                                farrierEn: farrierNote.en,
                                                farrierDate: horse?.last_farrier_date || '',
                                                wormingJp: wormingNote.jp,
                                                wormingEn: wormingNote.en,
                                                wormingDate: horse?.last_worming_date || '',
                                                feedingJp: '', feedingEn: '',
                                                exerciseJp: '', exerciseEn: '',
                                                commentJp: '', commentEn: '',
                                                outputMode: fallbackOutputMode,
                                                showLogo: fallbackOutputMode !== 'print',
                                            });
                                        } else {
                                            setInitialData({
                                            reportDate: defaultDate,
                                            horseNameJp: horse?.name || '',
                                            horseNameEn: horse?.name_en || '',
                                            sire: pedigree.sire,
                                            sireEn: pedigree.sireEn,
                                            sireJp: pedigree.sireJp,
                                            dam: pedigree.dam,
                                            damEn: pedigree.damEn,
                                            damJp: pedigree.damJp,
                                            conditionJp: '',
                                            conditionEn: '',
                                            ownerName: horse?.clients?.name || '',
                                            ownerNameEn: horse?.clients?.name_en || horse?.clients?.name || '',
                                            trainerNameJp: horse?.trainers?.trainer_name || '',
                                            trainerNameEn: horse?.trainers?.trainer_name_en || '',
                                            trainerLocation: horse?.trainers?.trainer_location || '',
                                            birthDate: horse?.birth_date || '',
                                            age: calculateHorseAge(horse?.birth_date),
                                            sex: horse?.sex || '',
                                            outputMode: resolveOutputMode(horse?.clients?.report_output_mode, horse?.trainers?.report_output_mode),
                                            showLogo: resolveOutputMode(horse?.clients?.report_output_mode, horse?.trainers?.report_output_mode) !== 'print',
                                            mainPhoto: '',
                                            originalPhoto: '',
                                            statusEn: 'Training', statusJp: '調整中',
                                            weight: latestWeight !== null ? `${latestWeight} kg` : latestMonthlyReport?.weight !== null && latestMonthlyReport?.weight !== undefined ? `${latestMonthlyReport.weight} kg` : '', targetEn: '', targetJp: '',
                                            commentEn: '', commentJp: '',
                                            weightHistory: weightHistory,
                                            weightHistoryFromMeasurements: true
                                        });
                                        }
                                        setLoading(false);
                                    }
                                }
                            } else {
                                // List horses fallback
                                const res = await fetch(`${supabaseUrl}/rest/v1/horses?select=id,name,name_en,horse_status&order=name`, { headers });
                                if (res.ok) {
                                    const allHorses = await res.json();
                                    if (isMounted) {
                                        setHorses(allHorses.filter(isReportSelectableHorse));
                                        setShowHorseSelector(true);
                                        setLoading(false);
                                    }
                                }
                            }
                        } else {
                            // Edit Report Fallback
                            const reportRes = await fetch(`${supabaseUrl}/rest/v1/reports?id=eq.${id}&select=*`, { headers });
                            if (!reportRes.ok) throw new Error("Report fetch failed");
                            const rData = await reportRes.json();
                            const report = rData[0];
                            if (!report) throw new Error("Report not found");

                            const horseRes = await fetch(`${supabaseUrl}/rest/v1/horses?id=eq.${report.horse_id}&select=*,clients(name,name_en,report_output_mode),trainers(trainer_name,trainer_name_en,trainer_location,trainer_location_en,report_output_mode)`, { headers });
                            const hData = await horseRes.json();
                            const horse = hData[0];
                            const historyRes = await fetch(`${supabaseUrl}/rest/v1/${getWeightHistoryPath(report.horse_id, report.title || report.created_at)}`, { headers });
                            const historyData = historyRes.ok ? await historyRes.json() : [];

                            if (isMounted) {
                                setHorseId(report.horse_id);
                                const metrics = report.metrics_json || {};
                                const pedigree = resolvePedigreeFields(horse, metrics);
                                const resolvedMode = resolveOutputMode(horse?.clients?.report_output_mode, horse?.trainers?.report_output_mode);
                                const showLogo = metrics.showLogo ?? (resolvedMode !== 'print');
                                const mergedHistory = mergeWeightHistory(
                                    buildWeightHistoryFromWeights(historyData || []),
                                    Array.isArray(metrics.weightHistory) ? metrics.weightHistory : [],
                                    report.title || report.created_at,
                                    report.weight ?? null
                                );
                                if (metrics.reportType === 'status') {
                                    setReportType('status');
                                    setInitialData({
                                        reportDate: report.title || new Date(report.created_at).toISOString().slice(0, 10),
                                        horseNameJp: metrics.horseNameJp || horse?.name || '',
                                        horseNameEn: metrics.horseNameEn || horse?.name_en || '',
                                        ownerName: metrics.ownerName || horse?.clients?.name || '',
                                        ownerNameEn: metrics.ownerNameEn || horse?.clients?.name_en || metrics.ownerName || horse?.clients?.name || '',
                                        trainerNameJp: metrics.trainerNameJp || horse?.trainers?.trainer_name || '',
                                        trainerNameEn: metrics.trainerNameEn || horse?.trainers?.trainer_name_en || '',
                                        sireJp: pedigree.sireJp,
                                        sireEn: pedigree.sireEn,
                                        damJp: pedigree.damJp,
                                        damEn: pedigree.damEn,
                                        weight: report.weight ? `${report.weight}kg` : '',
                                        weightDate: metrics.weightDate || '',
                                        sourceNotes: metrics.sourceNotes || '',
                                        reportJp: metrics.reportJp || '',
                                        reportEn: metrics.reportEn || '',
                                        assessmentJp: metrics.assessmentJp || '', assessmentEn: metrics.assessmentEn || '',
                                        managementJp: metrics.managementJp || '', managementEn: metrics.managementEn || '',
                                        nextStepsJp: metrics.nextStepsJp || '', nextStepsEn: metrics.nextStepsEn || '',
                                        commentJp: metrics.commentJp || (!metrics.reportJp ? report.body : '') || '',
                                        commentEn: metrics.commentEn || '',
                                        outputMode: metrics.outputMode === 'print' ? 'print' : 'pdf',
                                        showLogo
                                    } as Partial<StatusReportData>);
                                } else if (metrics.reportType === 'departure') {
                                    setReportType('departure');
                                    const metricsOutputMode = metrics.outputMode === 'print' || metrics.outputMode === 'pdf'
                                        ? metrics.outputMode
                                        : resolvedMode;
                                    setInitialData({
                                        reportDate: report.title || new Date(report.created_at).toISOString().slice(0, 10),
                                        horseNameJp: metrics.horseNameJp || horse?.name || '',
                                        horseNameEn: metrics.horseNameEn || horse?.name_en || '',
                                        sexAgeJp: metrics.sexAgeJp || formatSexAge(horse?.sex, horse?.birth_date, 'ja'),
                                        sexAgeEn: metrics.sexAgeEn || formatSexAge(horse?.sex, horse?.birth_date, 'en'),
                                        sireJp: pedigree.sireJp,
                                        sireEn: pedigree.sireEn,
                                        damJp: pedigree.damJp,
                                        damEn: pedigree.damEn,
                                        ownerName: metrics.ownerName || horse?.clients?.name || '',
                                        ownerNameEn: metrics.ownerNameEn || horse?.clients?.name_en || metrics.ownerName || horse?.clients?.name || '',
                                        trainerNameJp: metrics.trainerNameJp || horse?.trainers?.trainer_name || '',
                                        trainerNameEn: metrics.trainerNameEn || horse?.trainers?.trainer_name_en || '',
                                        weight: report.weight ? `${report.weight}kg` : '',
                                        weightDate: metrics.weightDate || '',
                                        farrierJp: metrics.farrierJp || '',
                                        farrierEn: metrics.farrierEn || '',
                                        farrierDate: metrics.farrierDate || '',
                                        wormingJp: metrics.wormingJp || '',
                                        wormingEn: metrics.wormingEn || '',
                                        wormingDate: metrics.wormingDate || '',
                                        feedingJp: metrics.feedingJp || '',
                                        feedingEn: metrics.feedingEn || '',
                                        exerciseJp: metrics.exerciseJp || '',
                                        exerciseEn: metrics.exerciseEn || '',
                                        commentJp: report.body || metrics.commentJp || '',
                                        commentEn: metrics.commentEn || '',
                                        closingMessageJp: metrics.closingMessageJp || DEFAULT_DEPARTURE_CLOSING_MESSAGE.jp,
                                        closingMessageEn: metrics.closingMessageEn || DEFAULT_DEPARTURE_CLOSING_MESSAGE.en,
                                        closingMessageVersion: metrics.closingMessageVersion || DEPARTURE_CLOSING_MESSAGE_VERSION,
                                        outputMode: metricsOutputMode,
                                        showLogo: metrics.showLogo ?? (metricsOutputMode !== 'print'),
                                    });
                                } else setInitialData({
                                    reportDate: report.title || new Date(report.created_at).toISOString().slice(0, 7).replace('-', '.'),
                                    horseNameJp: metrics.horseNameJp || horse?.name || '',
                                    horseNameEn: metrics.horseNameEn || horse?.name_en || '',
                                    sire: pedigree.sire,
                                    sireEn: pedigree.sireEn,
                                    sireJp: pedigree.sireJp,
                                    dam: pedigree.dam,
                                    damEn: pedigree.damEn,
                                    damJp: pedigree.damJp,
                                    conditionJp: metrics.conditionJp || report.condition || '',
                                    conditionEn: metrics.conditionEn || '',
                                    ownerName: horse?.clients?.name || '',
                                    ownerNameEn: horse?.clients?.name_en || horse?.clients?.name || '',
                                    trainerNameJp: horse?.trainers?.trainer_name || '',
                                    trainerNameEn: horse?.trainers?.trainer_name_en || '',
                                    trainerLocation: horse?.trainers?.trainer_location || '',
                                    trainerLocationEn: horse?.trainers?.trainer_location_en || '',
                                    birthDate: horse?.birth_date || '',
                                    age: calculateHorseAge(horse?.birth_date),
                                    sex: metrics.sex || horse?.sex || '',
                                    outputMode: resolvedMode,
                                    showLogo: showLogo,
                                    commentJp: report.body || '',
                                    commentEn: metrics.commentEn || '',
                                    weight: report.weight ? `${report.weight} kg` : '',
                                    statusJp: report.status_training || '',
                                    statusEn: metrics.statusEn || '',
                                    targetJp: report.target || '',
                                    targetEn: metrics.targetEn || '',
                                    weightHistory: mergedHistory,
                                    weightHistoryFromMeasurements: true,
                                    mainPhoto: report.main_photo_url || horse?.photo_url || '',
                                    originalPhoto: report.main_photo_url || horse?.photo_url || '',
                                    logo: null
                                });
                                setReviewStatus(report.review_status || 'draft');
                                setLoading(false);
                            }
                        }
                    } catch (fallbackError) {
                        console.error('Fallback failed:', fallbackError);
                        if (isMounted) setLoading(false);
                    }
                } else if (isMounted) {
                    setLoading(false);
                }
            }
        };

        fetchReportData();
        return () => { isMounted = false; };
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [id, isNew, user?.id, session?.access_token, isDirty]);

    useEffect(() => {
        if (loading) return;
        if (draftPromptedKey === draftKey) return;
        if (typeof window === 'undefined') return;

        const localRaw = window.localStorage.getItem(draftKey);
        let localDraft: { updatedAt?: string; reportType?: ReportKind; data?: EditorData } | null = null;
        if (localRaw) {
            try {
                localDraft = JSON.parse(localRaw);
            } catch (err) {
                console.warn('Failed to parse local draft data', err);
            }
        }

        const load = async () => {
            const remoteDraft = await fetchRemoteDraft();
            const localTime = localDraft?.updatedAt ? new Date(localDraft.updatedAt).getTime() : 0;
            const remoteTime = remoteDraft?.updated_at ? new Date(remoteDraft.updated_at).getTime() : 0;
            const useRemote = remoteTime > localTime;

            const chosenData = useRemote ? remoteDraft?.data : localDraft?.data;
            const chosenType = useRemote ? remoteDraft?.report_type : localDraft?.reportType;
            const chosenUpdated = useRemote ? remoteDraft?.updated_at : localDraft?.updatedAt;

            const hasData = chosenData && Object.keys(chosenData).length > 0;
            if (!hasData) {
                setDraftPromptedKey(draftKey);
                return;
            }

            const label = chosenUpdated ? new Date(chosenUpdated).toLocaleString() : 'recent';
            if (window.confirm(`Unsaved draft found (${label}). Restore?`)) {
                const latestCareRecords = horseId && chosenType === 'monthly'
                    ? await fetchCareRecords(horseId)
                    : [];
                const mergedDraftData = mergeDraftCareRecords(
                    chosenData as EditorData | null | undefined,
                    latestCareRecords,
                    chosenType === 'departure' || chosenType === 'monthly' || chosenType === 'status' ? chosenType : null
                );
                const mergedDraftWithPedigree = await mergeLatestHorsePedigree(
                    mergedDraftData as EditorData | null | undefined,
                    chosenType === 'departure' || chosenType === 'monthly' || chosenType === 'status' ? chosenType : null
                );
                let restoredData: Partial<EditorData> = mergedDraftWithPedigree || {};
                if (chosenType === 'monthly' && horseId) {
                    let weightHistory: WeightHistoryPoint[] = [];
                    try {
                        weightHistory = await fetchWeightHistoryForReport(horseId, restoredData.reportDate);
                    } catch {
                        // 復元した編集内容は保持し、再取得失敗時も古い／未来のグラフは残さない。
                    }
                    restoredData = {
                        ...restoredData,
                        weightHistory,
                        weightHistoryFromMeasurements: true
                    };
                }
                if (chosenType === 'departure' || chosenType === 'monthly' || chosenType === 'status') {
                    setReportType(chosenType);
                }
                setInitialData(restoredData);
                reportDataRef.current = restoredData as EditorData;
                setIsDirty(true);
            }
            setDraftPromptedKey(draftKey);
        };

        load().catch(() => setDraftPromptedKey(draftKey));
    }, [draftKey, draftPromptedKey, loading, horseId, mergeLatestHorsePedigree]);

    const handleSelectHorse = async (selectedHorseId: string) => {
        setHorseId(selectedHorseId);
        setShowHorseSelector(false);
        setLoading(true);
        setIsDirty(false);
        const defaultDate = new Date().toISOString().slice(0, 7).replace('-', '.');

        // Fetch horse details
        const horseArr = await restGet(`horses?id=eq.${selectedHorseId}&select=*,clients(name,name_en,report_output_mode),trainers(trainer_name,trainer_name_en,trainer_location,trainer_location_en,report_output_mode)`);
        const horse = horseArr?.[0];

        // レポート基準日以前の実測値を直近6件取得する。
        const weights = await restGet(getWeightHistoryPath(selectedHorseId, defaultDate));

        const latestWeightEntry = await fetchLatestWeightEntry(selectedHorseId);
        const latestMonthlyReport = await fetchLatestMonthlyReport(selectedHorseId);
        const careRecords = await fetchCareRecords(selectedHorseId);

        const weightHistoryFromWeights = buildWeightHistoryFromWeights(weights || []);

        const latestWeightValue = latestWeightEntry?.weight ?? latestMonthlyReport?.weight ?? null;
        const latestWeightDate = latestWeightEntry?.measured_at || '';
        const latestHistory = latestMonthlyReport?.metrics_json?.weightHistory;
        const weightHistory = mergeWeightHistory(
            weightHistoryFromWeights,
            Array.isArray(latestHistory) ? latestHistory : [],
            defaultDate,
            latestWeightValue
        );

        if (reportType === 'status') {
            const pedigree = resolvePedigreeFields(horse);
            setInitialData({
                reportDate: new Date().toISOString().slice(0, 10),
                horseNameJp: horse?.name || '',
                horseNameEn: horse?.name_en || '',
                sireJp: pedigree.sireJp,
                sireEn: pedigree.sireEn,
                damJp: pedigree.damJp,
                damEn: pedigree.damEn,
                ownerName: horse?.clients?.name || '',
                ownerNameEn: horse?.clients?.name_en || horse?.clients?.name || '',
                trainerNameJp: horse?.trainers?.trainer_name || '',
                trainerNameEn: horse?.trainers?.trainer_name_en || '',
                weight: latestWeightValue !== null ? `${latestWeightValue}kg` : '',
                weightDate: latestWeightDate || '',
                sourceNotes: '',
                reportJp: '',
                reportEn: '',
                assessmentJp: '', assessmentEn: '', managementJp: '', managementEn: '',
                nextStepsJp: '', nextStepsEn: '', commentJp: '', commentEn: ''
            } as Partial<StatusReportData>);
        } else if (reportType === 'departure') {
            const pedigree = resolvePedigreeFields(horse);
            const farrierNote = resolveBilingualNote(horse?.last_farrier_note);
            const wormingNote = resolveBilingualNote(horse?.last_worming_note);
            setInitialData({
                reportDate: new Date().toISOString().slice(0, 10),
                horseNameJp: horse?.name || '',
                horseNameEn: horse?.name_en || '',
                sexAgeJp: formatSexAge(horse?.sex, horse?.birth_date, 'ja'),
                sexAgeEn: formatSexAge(horse?.sex, horse?.birth_date, 'en'),
                sireJp: pedigree.sireJp,
                sireEn: pedigree.sireEn,
                damJp: pedigree.damJp,
                damEn: pedigree.damEn,
                ownerName: horse?.clients?.name || '',
                ownerNameEn: horse?.clients?.name_en || horse?.clients?.name || '',
                trainerNameJp: horse?.trainers?.trainer_name || '',
                trainerNameEn: horse?.trainers?.trainer_name_en || '',
                weight: latestWeightValue !== null ? `${latestWeightValue}kg` : '',
                weightDate: latestWeightDate || '',
                farrierJp: farrierNote.jp,
                farrierEn: farrierNote.en,
                farrierDate: horse?.last_farrier_date || '',
                wormingJp: wormingNote.jp,
                wormingEn: wormingNote.en,
                wormingDate: horse?.last_worming_date || '',
                feedingJp: '',
                feedingEn: '',
                exerciseJp: '',
                exerciseEn: '',
                commentJp: '',
                commentEn: ''
            });
        } else {
            const pedigree = resolvePedigreeFields(horse);
            setInitialData({
                reportDate: defaultDate,
                horseNameJp: horse?.name || '',
                horseNameEn: horse?.name_en || '',
                sire: pedigree.sire,
                sireEn: pedigree.sireEn,
                sireJp: pedigree.sireJp,
                dam: pedigree.dam,
                damEn: pedigree.damEn,
                damJp: pedigree.damJp,
                ownerName: horse?.clients?.name || '',
                ownerNameEn: horse?.clients?.name_en || horse?.clients?.name || '',
                trainerNameJp: horse?.trainers?.trainer_name || '',
                trainerNameEn: horse?.trainers?.trainer_name_en || '',
                trainerLocation: horse?.trainers?.trainer_location || '',
                trainerLocationEn: horse?.trainers?.trainer_location_en || '',
                birthDate: horse?.birth_date || '',
                age: calculateHorseAge(horse?.birth_date),
                sex: horse?.sex || '',
                outputMode: resolveOutputMode(horse?.clients?.report_output_mode, horse?.trainers?.report_output_mode),
                showLogo: resolveOutputMode(horse?.clients?.report_output_mode, horse?.trainers?.report_output_mode) !== 'print',
                mainPhoto: '',
                originalPhoto: '',
                statusEn: 'Training', statusJp: '調整中',
                weight: latestWeightValue !== null ? `${latestWeightValue} kg` : '', targetEn: '', targetJp: '',
                commentEn: '', commentJp: '',
                careRecords: careRecords,
                weightHistory: weightHistory,
                weightHistoryFromMeasurements: true
            });
        }
        setLoading(false);
    };

    const handleDataChange = useCallback((data: EditorData) => {
        const previousData = reportDataRef.current;
        reportDataRef.current = data;
        if (reportType === 'monthly' && horseId && previousData && data.reportDate && data.reportDate !== previousData.reportDate) {
            const requestId = ++weightHistoryRequestRef.current;
            const clearedData = {
                ...data,
                weightHistory: [],
                weightHistoryFromMeasurements: true
            };
            reportDataRef.current = clearedData;
            setInitialData(clearedData);
            const refreshPromise = (async () => {
                let weightHistory: WeightHistoryPoint[] = [];
                try {
                    weightHistory = await fetchWeightHistoryForReport(horseId, data.reportDate);
                } catch {
                    // 失敗時は空配列のままとし、旧基準日の履歴を表示しない。
                }
                if (requestId !== weightHistoryRequestRef.current) return;
                const latestData = reportDataRef.current;
                if (!latestData || latestData.reportDate !== data.reportDate) return;
                const refreshedData = {
                    ...latestData,
                    weightHistory,
                    weightHistoryFromMeasurements: true
                };
                reportDataRef.current = refreshedData;
                setInitialData(refreshedData);
            })();
            weightHistoryRefreshRef.current = refreshPromise;
            void refreshPromise.finally(() => {
                if (weightHistoryRefreshRef.current === refreshPromise) {
                    weightHistoryRefreshRef.current = null;
                }
            });
        }
        if (suppressDirtyRef.current) {
            suppressDirtyRef.current = false;
            return;
        }
        setIsDirty(true);
        setAutosaveStatus('Saving draft...');
    }, [horseId, reportType, session?.access_token]);

    useEffect(() => {
        if (typeof window === 'undefined') return;
        if (!reportDataRef.current) return;
        if (saving) return;

        if (autosaveTimerRef.current) {
            window.clearTimeout(autosaveTimerRef.current);
        }

        autosaveTimerRef.current = window.setTimeout(() => {
            try {
                const draftData = stripDraftImagePayload(reportDataRef.current as EditorData);
                const payload = {
                    updatedAt: new Date().toISOString(),
                    reportType,
                    data: draftData
                };
                window.localStorage.setItem(draftKey, JSON.stringify(payload));
                setAutosaveStatus('Saved locally');
                setAutosaveStamp(Date.now());
            } catch (err) {
                console.warn('Failed to store draft', err);
            }
            const now = Date.now();
            const currentData = reportDataRef.current as EditorData | null;
            const hasInlinePhoto = !!(currentData && 'mainPhoto' in currentData && typeof currentData.mainPhoto === 'string' && currentData.mainPhoto.startsWith('data:'));
            const remoteInterval = hasInlinePhoto ? 120_000 : 30_000;
            if (now - lastRemoteSaveRef.current >= remoteInterval) {
                void saveRemoteDraft();
            }
        }, 300);

        return () => {
            if (autosaveTimerRef.current) {
                window.clearTimeout(autosaveTimerRef.current);
            }
        };
    }, [draftKey, reportType, isDirty, saving]);

    useEffect(() => {
        if (!session?.access_token) return;
        if (remoteAutosaveTimerRef.current) {
            window.clearInterval(remoteAutosaveTimerRef.current);
        }
        remoteAutosaveTimerRef.current = window.setInterval(() => {
            if (!reportDataRef.current) return;
            if (!isDirty) return;
            if (saving) return;
            const currentData = reportDataRef.current as EditorData;
            const hasInlinePhoto = 'mainPhoto' in currentData && typeof currentData.mainPhoto === 'string' && currentData.mainPhoto.startsWith('data:');
            if (hasInlinePhoto && Date.now() - lastRemoteSaveRef.current < 120_000) return;
            void saveRemoteDraft();
        }, 30_000);

        return () => {
            if (remoteAutosaveTimerRef.current) {
                window.clearInterval(remoteAutosaveTimerRef.current);
                remoteAutosaveTimerRef.current = null;
            }
        };
    }, [session?.access_token, isDirty, draftKey, saving]);

    useEffect(() => {
        const handleBeforeUnload = (event: BeforeUnloadEvent) => {
            if (!isDirty) return;
            event.preventDefault();
            event.returnValue = '';
        };

        window.addEventListener('beforeunload', handleBeforeUnload);
        return () => window.removeEventListener('beforeunload', handleBeforeUnload);
    }, [isDirty]);

    async function uploadImage(base64Data: string, path: string): Promise<{ url: string | null, error: unknown }> {
        try {
            const apiBase = (process.env.NEXT_PUBLIC_API_URL || '').replace(/\/$/, '');
            if (!apiBase || !session?.access_token) {
                throw new Error('Missing upload API configuration');
            }
            const controller = new AbortController();
            const timeoutId = window.setTimeout(() => controller.abort(), 90_000);
            const res = await fetch(`${apiBase}/storage/upload`, {
                method: 'POST',
                headers: {
                    Authorization: `Bearer ${session.access_token}`,
                    'Content-Type': 'application/json'
                },
                body: JSON.stringify({ path, dataUrl: base64Data }),
                signal: controller.signal
            }).finally(() => {
                window.clearTimeout(timeoutId);
            });

            if (!res.ok) {
                const text = await res.text();
                console.error('Upload Error:', text);
                return { url: null, error: new Error(text || `Storage upload failed: ${res.status}`) };
            }

            const json = await res.json();
            return { url: json.url || null, error: null };
        } catch (e) {
            console.error('Image Processing Error:', e);
            return { url: null, error: e };
        }
    }

    async function requestReportIndex(reportId: string | null) {
        if (!reportId) return;
        const apiBase = (process.env.NEXT_PUBLIC_API_URL || '').replace(/\/$/, '');
        if (!apiBase || !session?.access_token) return;
        try {
            const response = await fetch(`${apiBase}/index-report`, {
                method: 'POST',
                headers: {
                    Authorization: `Bearer ${session.access_token}`,
                    'Content-Type': 'application/json'
                },
                body: JSON.stringify({ reportId })
            });
            if (!response.ok) {
                console.warn('Report semantic index request failed:', response.status, await response.text());
            }
        } catch (error) {
            console.warn('Report semantic index request failed:', error);
        }
    }

    async function saveReport() {
        if (!reportDataRef.current || !id) return;
        if (!horseId) {
            alert("No horse selected!");
            return;
        }

        setSaving(true);
        setSaveStage('saving');
        const d = reportDataRef.current;
        const saveTimeout = window.setTimeout(() => {
            console.warn('Save timed out, resetting UI');
            setSaving(false);
            setSaveStage('idle');
            alert('Save is taking too long. Please try again.');
        }, 150000);

        try {
            if (reportType === 'status') {
                const status = d as StatusReportData;
                const metricsJson = {
                    reportType: 'status',
                    horseNameJp: status.horseNameJp,
                    horseNameEn: status.horseNameEn,
                    ownerName: status.ownerName,
                    ownerNameEn: status.ownerNameEn,
                    trainerNameJp: status.trainerNameJp,
                    trainerNameEn: status.trainerNameEn,
                    sireJp: status.sireJp,
                    sireEn: status.sireEn,
                    damJp: status.damJp,
                    damEn: status.damEn,
                    weightDate: status.weightDate,
                    sourceNotes: status.sourceNotes,
                    reportJp: status.reportJp,
                    reportEn: status.reportEn,
                    assessmentJp: status.assessmentJp,
                    assessmentEn: status.assessmentEn,
                    managementJp: status.managementJp,
                    managementEn: status.managementEn,
                    nextStepsJp: status.nextStepsJp,
                    nextStepsEn: status.nextStepsEn,
                    commentJp: status.commentJp,
                    commentEn: status.commentEn,
                    outputMode: status.outputMode || 'pdf',
                    showLogo: status.showLogo ?? true
                };
                const payload = {
                    horse_id: horseId,
                    title: status.reportDate,
                    body: status.reportJp || status.commentJp || null,
                    weight: parseFloat((status.weight || '').replace(/[^0-9.]/g, '') || '0'),
                    status_training: 'Treatment Update',
                    condition: status.assessmentJp || status.reportJp?.slice(0, 1000) || null,
                    target: status.nextStepsJp || null,
                    metrics_json: metricsJson,
                    updated_at: new Date().toISOString()
                };
                let newReportId: string | null = null;
                if (isNew) {
                    const res = await fetchRestWithRetry(`${supabaseUrl}/rest/v1/reports`, { method: 'POST', body: JSON.stringify(payload) });
                    if (!res.ok) throw new Error(`REST insert failed: ${res.status} ${await res.text()}`);
                    const saved = await res.json();
                    newReportId = saved?.[0]?.id ?? null;
                } else {
                    const res = await fetchRestWithRetry(`${supabaseUrl}/rest/v1/reports?id=eq.${id}`, { method: 'PATCH', body: JSON.stringify(payload) });
                    if (!res.ok) throw new Error(`REST update failed: ${res.status} ${await res.text()}`);
                }
                setLastSaved(new Date());
                setIsDirty(false);
                setSaving(false);
                setSaveStage('idle');
                window.localStorage.removeItem(draftKey);
                void deleteRemoteDraft();
                setAutosaveStatus('Saved');
                setAutosaveStamp(Date.now());
                void requestReportIndex(newReportId || (typeof id === 'string' ? id : null));
                if (isNew && newReportId) router.replace(`/reports/${newReportId}`);
                return;
            }

            if (reportType === 'departure') {
                let dep = d as DepartureReportData;
                const pendingTranslations = getDepartureTranslationRequests(dep);
                if (pendingTranslations.length > 0) {
                    setSaveStage('translating');
                }
                const translationResult = await fillMissingDepartureTranslations(dep);
                dep = translationResult.data;
                if (translationResult.translatedKeys.length > 0) {
                    reportDataRef.current = dep;
                }
                setSaveStage('saving');
                const metricsJson = {
                    reportType: 'departure',
                    horseNameJp: dep.horseNameJp,
                    horseNameEn: dep.horseNameEn,
                    sexAgeJp: dep.sexAgeJp,
                    sexAgeEn: dep.sexAgeEn,
                    sireJp: dep.sireJp,
                    sireEn: dep.sireEn,
                    damJp: dep.damJp,
                    damEn: dep.damEn,
                    ownerName: dep.ownerName,
                    ownerNameEn: dep.ownerNameEn,
                    trainerNameJp: dep.trainerNameJp,
                    trainerNameEn: dep.trainerNameEn,
                    weightDate: dep.weightDate,
                    farrierJp: dep.farrierJp,
                    farrierEn: dep.farrierEn,
                    farrierDate: dep.farrierDate,
                    wormingJp: dep.wormingJp,
                    wormingEn: dep.wormingEn,
                    wormingDate: dep.wormingDate,
                    feedingJp: dep.feedingJp,
                    feedingEn: dep.feedingEn,
                    exerciseJp: dep.exerciseJp,
                    exerciseEn: dep.exerciseEn,
                    commentJp: dep.commentJp,
                    commentEn: dep.commentEn,
                    closingMessageJp: dep.closingMessageJp || DEFAULT_DEPARTURE_CLOSING_MESSAGE.jp,
                    closingMessageEn: dep.closingMessageEn || DEFAULT_DEPARTURE_CLOSING_MESSAGE.en,
                    closingMessageVersion: dep.closingMessageVersion || DEPARTURE_CLOSING_MESSAGE_VERSION,
                    outputMode: dep.outputMode || 'pdf',
                    showLogo: dep.showLogo ?? true
                };

                const payload = {
                    horse_id: horseId,
                    title: dep.reportDate,
                    body: dep.commentJp || null,
                    weight: parseFloat(dep.weight.replace(/[^0-9.]/g, '') || '0'),
                    status_training: 'Departed',
                    metrics_json: metricsJson,
                    updated_at: new Date().toISOString()
                };

                let newReportId: string | null = null;
                if (isNew) {
                    const res = await fetchRestWithRetry(`${supabaseUrl}/rest/v1/reports`, {
                        method: 'POST',
                        body: JSON.stringify(payload)
                    });
                    if (!res.ok) {
                        const text = await res.text();
                        throw new Error(`REST insert failed: ${res.status} ${text}`);
                    }
                    const data = await res.json();
                    newReportId = data?.[0]?.id ?? null;
                } else {
                    const res = await fetchRestWithRetry(`${supabaseUrl}/rest/v1/reports?id=eq.${id}`, {
                        method: 'PATCH',
                        body: JSON.stringify(payload)
                    });
                    if (!res.ok) {
                        const text = await res.text();
                        throw new Error(`REST update failed: ${res.status} ${text}`);
                    }
                }

                setLastSaved(new Date());
                if (translationResult.translatedKeys.length > 0) {
                    suppressDirtyRef.current = true;
                    setInitialData((previous) => ({ ...previous, ...dep }));
                }
                setIsDirty(false);
                setSaving(false);
                setSaveStage('idle');
                if (typeof window !== 'undefined') {
                    window.localStorage.removeItem(draftKey);
                }
                void deleteRemoteDraft();
                setAutosaveStatus('Saved');
                setAutosaveStamp(Date.now());
                void requestReportIndex(newReportId || (typeof id === 'string' ? id : null));
                if (isNew && newReportId) {
                    router.replace(`/reports/${newReportId}`);
                }
                return;
            }

            const monthly = d as ReportData;
            let mainPhotoUrl = monthly.mainPhoto;
            const isNewPhoto = !!monthly.mainPhoto && (monthly.mainPhoto.startsWith('data:') || monthly.mainPhoto.startsWith('blob:'));
            const isSameAsOriginal = !!monthly.originalPhoto && monthly.mainPhoto === monthly.originalPhoto;
            // const logoUrl = d.logo; // Unused
            // Check if mainPhoto is new (Base64 or Blob) - only upload if changed
            if (isNewPhoto && !isSameAsOriginal) {
                console.log('[save] uploading photo');
                const fileName = `main_${Date.now()}.jpg`;
                const reportPathId = isNew ? `temp_${Date.now()}` : id;
                const path = `${horseId}/${reportPathId}/${fileName}`;
                const { url: uploadedUrl, error: uploadError } = await uploadImage(monthly.mainPhoto, path);
                if (uploadedUrl) {
                    mainPhotoUrl = uploadedUrl;
                } else {
                    const errorMsg = (uploadError as { message?: string })?.message || JSON.stringify(uploadError) || "Unknown Error";
                    alert(`Failed to upload image.\nError: ${errorMsg}\n\nPlease check Supabase Storage policies.`);
                    setSaving(false);
                    window.clearTimeout(saveTimeout);
                    return;
                }
                console.log('[save] upload done');
            } else if (isSameAsOriginal) {
                mainPhotoUrl = monthly.originalPhoto || monthly.mainPhoto;
            }

        // Pack extra fields into metrics_json
        const metricsJson = {
            reportType: 'monthly',
            commentEn: monthly.commentEn,
            statusEn: monthly.statusEn,
            targetEn: monthly.targetEn,
            careRecordsSnapshot: monthly.careRecords || [],
            weightHistory: monthly.weightHistory,
            sireEn: monthly.sireEn,
            sireJp: monthly.sireJp,
            damEn: monthly.damEn,
            damJp: monthly.damJp,
            sex: monthly.sex || '',
            showLogo: monthly.showLogo ?? true,
            horseNameJp: monthly.horseNameJp,
            horseNameEn: monthly.horseNameEn,
            ownerName: monthly.ownerName,
            ownerNameEn: monthly.ownerNameEn,
            conditionJp: monthly.conditionJp,
            conditionEn: monthly.conditionEn
        };

        const payload = {
            horse_id: horseId, // Ensure horse_id is set
            title: monthly.reportDate, // Store report date in title
            body: monthly.commentJp,
            weight: parseFloat(monthly.weight.replace(/[^0-9.]/g, '') || '0'),
            status_training: monthly.statusJp, // Map statusJp to status_training
            condition: monthly.conditionJp || null,
            target: monthly.targetJp, // Map targetJp to target
            metrics_json: metricsJson,
            main_photo_url: mainPhotoUrl,
            updated_at: new Date().toISOString()
        };

            let newReportId: string | null = null;
            if (isNew) {
                const res = await fetchRestWithRetry(`${supabaseUrl}/rest/v1/reports`, {
                    method: 'POST',
                    body: JSON.stringify(payload)
                });
                if (!res.ok) {
                    const text = await res.text();
                    throw new Error(`REST insert failed: ${res.status} ${text}`);
                }
                const data = await res.json();
                newReportId = data?.[0]?.id ?? null;
            } else {
                const res = await fetchRestWithRetry(`${supabaseUrl}/rest/v1/reports?id=eq.${id}`, {
                    method: 'PATCH',
                    body: JSON.stringify(payload)
                });
                if (!res.ok) {
                    const text = await res.text();
                    throw new Error(`REST update failed: ${res.status} ${text}`);
                }
            }

        setSaving(false);
        setSaveStage('idle');
        setLastSaved(new Date());
        setIsDirty(false);
        if (typeof window !== 'undefined') {
            window.localStorage.removeItem(draftKey);
        }
        void deleteRemoteDraft();
        setAutosaveStatus('Saved');
        setAutosaveStamp(Date.now());
        void requestReportIndex(newReportId || (typeof id === 'string' ? id : null));

        // Update horse metadata in the background so report save completion is not blocked.
        if (horseId) {
            const horsePayload = {
                name: monthly.horseNameJp,
                name_en: monthly.horseNameEn,
                sire: monthly.sireJp || monthly.sire,
                dam: monthly.damJp || monthly.dam,
                sire_en: monthly.sireEn || null,
                dam_en: monthly.damEn || null,
                birth_date: monthly.birthDate || null,
                sex: monthly.sex || null,
                photo_url: mainPhotoUrl,
                updated_at: new Date().toISOString()
            };
            fetchRestWithRetry(`${supabaseUrl}/rest/v1/horses?id=eq.${horseId}`, {
                method: 'PATCH',
                body: JSON.stringify(horsePayload)
            }).catch((horseUpdateError) => {
                console.warn('Horse update failed:', horseUpdateError);
            });
        }

            if (isNew && newReportId) {
                router.replace(`/reports/${newReportId}`);
            } else {
                if (monthly.mainPhoto.startsWith('data:') || monthly.mainPhoto.startsWith('blob:')) {
                    if (reportDataRef.current && 'mainPhoto' in reportDataRef.current) {
                        reportDataRef.current.mainPhoto = mainPhotoUrl;
                    }
                }
            }
        } catch (err) {
            console.error('Save failed:', err);
            const detail = err instanceof Error ? err.message : String(err);
            alert(reportType === 'departure'
                ? `Save failed. The missing Japanese/English fields could not be completed.\n${detail}`
                : 'Save failed. Please try again.');
            setSaving(false);
            setSaveStage('idle');
        } finally {
            window.clearTimeout(saveTimeout);
        }
    }

    const handleUpdateStatus = async (newStatus: string) => {
        if (!id || isNew) {
            alert("Please save the report first.");
            return;
        }
        if (!confirm(`Change status to "${newStatus}"?`)) return;

        setSaving(true);
        try {
            const res = await fetchRestWithRetry(`${supabaseUrl}/rest/v1/reports?id=eq.${id}`, {
                method: 'PATCH',
                body: JSON.stringify({ review_status: newStatus })
            });
            if (!res.ok) {
                const text = await res.text();
                throw new Error(`Status update failed: ${res.status} ${text}`);
            }
            setReviewStatus(newStatus);
        } catch (error) {
            const msg = (error as { message?: string })?.message || JSON.stringify(error);
            alert("Error updating status: " + msg);
        }
        setSaving(false);
    };

    const printReportWhenReady = useCallback(async () => {
        while (weightHistoryRefreshRef.current) await weightHistoryRefreshRef.current;
        await waitForPrintReady(document.querySelector('#report-preview'));
        window.print();
    }, []);

    const handlePrint = () => {
        const currentData = reportDataRef.current;
        if (currentData) {
            setInitialData({
                ...currentData,
                outputMode: 'print',
                showLogo: currentData.showLogo
            });
        }
        setPrintOverride(true);

        window.setTimeout(() => {
            void printReportWhenReady();
        }, 250);
    };

    useEffect(() => {
        const handleAfterPrint = () => {
            if (!isPrintView) {
                setPrintOverride(false);
            }
        };
        window.addEventListener('afterprint', handleAfterPrint);
        return () => window.removeEventListener('afterprint', handleAfterPrint);
    }, [isPrintView]);

    useEffect(() => {
        if (!isPrintView || !isAutoPrintView || loading) return;
        const timer = window.setTimeout(() => {
            void printReportWhenReady();
        }, 500);
        return () => window.clearTimeout(timer);
    }, [isPrintView, isAutoPrintView, loading, printReportWhenReady]);

    if (loading) return <div className="min-h-screen flex items-center justify-center text-gray-400">Loading Report...</div>;

    if (showHorseSelector) {
        return (
            <div className="min-h-screen flex items-start justify-center pt-10 sm:pt-20 bg-gray-100 font-sans px-4">
                <div className="bg-white p-6 sm:p-8 rounded-xl shadow-xl w-full max-w-2xl border border-stone-200">
                    <div className="flex justify-between items-center mb-3">
                        <h2 className="text-2xl font-bold text-[#1a3c34]">Select a Horse</h2>
                        <LanguageToggle />
                    </div>
                    <p className="text-stone-500 mb-6 text-sm">Please select a horse to create a report for.</p>
                    <div className="space-y-2 max-h-[60vh] overflow-y-auto custom-scrollbar pr-2">
                        {horses.map(h => (
                            <button
                                key={h.id}
                                onClick={() => handleSelectHorse(h.id)}
                                className="w-full text-left p-4 hover:bg-[#1a3c34]/5 border border-stone-200 rounded-lg transition-all duration-200 text-lg text-[#1a3c34] font-medium block group"
                            >
                                {h.name} <span className="text-sm text-stone-400 ml-2 font-normal">{h.name_en}</span>
                            </button>
                        ))}
                    </div>
                </div>
            </div>
        )
    }

    return (
        <div className={`${reportType === 'departure' ? 'departure-editor ' : ''}fixed inset-0 overflow-y-auto overscroll-y-contain md:static md:h-screen md:overflow-hidden flex flex-col items-stretch md:items-center py-2 sm:py-8 font-sans print:py-0 print:block print:static print:min-h-0 print:h-auto print:overflow-visible print:bg-white bg-gray-100`}>
            {/* Control Panel (Hidden in Print) */}
            <div className="control-panel w-full max-w-[210mm] bg-[#222] text-white p-3 sm:p-4 rounded-none sm:rounded-md mb-3 sm:mb-6 flex flex-col gap-3 sm:gap-4 sm:flex-row sm:justify-between sm:items-center shadow-lg no-print md:sticky md:top-4 z-50">
                <div className="flex items-start w-full sm:w-auto justify-between sm:justify-start gap-3 sm:gap-4">
                    <button
                        type="button"
                        onClick={() => {
                            if (typeof window !== 'undefined' && window.history.length > 1) {
                                router.back();
                                return;
                            }
                            router.push('/dashboard');
                        }}
                        className="text-gray-400 hover:text-white transition-colors flex items-center gap-1"
                    >
                        <ArrowLeft size={20} /> <span className="sm:hidden text-xs">Back</span>
                    </button>
                    <div className="flex min-w-0 flex-1 flex-col sm:flex-none">
                        <span className="font-bold text-sm">{isNew ? 'New Report' : 'Report Editor'}</span>
                        {lastSaved && <span className="text-[10px] text-gray-500 flex items-center gap-1"><Check size={8} /> Saved {lastSaved.toLocaleTimeString()}</span>}
                        {autosaveStatus && (
                            <span className="text-[10px] text-gray-400 break-words">
                                {autosaveStatus} {autosaveStamp ? `· ${new Date(autosaveStamp).toLocaleTimeString()}` : ''}
                            </span>
                        )}
                    </div>
                    <div className="sm:hidden">
                        <LanguageToggle />
                    </div>
                </div>

                <div className="flex w-full flex-wrap items-center gap-2 sm:gap-3 sm:w-auto sm:justify-end">
                    <div className="hidden sm:block">
                        <LanguageToggle />
                    </div>

                    {/* Review Workflow Buttons */}
                    {reviewStatus === 'draft' && (
                        <button
                            onClick={() => handleUpdateStatus('pending_jp_check')}
                            className="bg-indigo-600 hover:bg-indigo-500 text-white px-3 py-2 sm:px-4 rounded text-sm font-bold flex items-center justify-center gap-2 transition-all flex-1 sm:flex-none min-w-[140px]"
                            title="Request Review"
                        >
                            <Send size={16} /> <span className="hidden sm:inline">Request Review</span>
                            <span className="sm:hidden">Review</span>
                        </button>
                    )}

                    {(reviewStatus === 'pending_jp_check' || reviewStatus === 'pending_en_check') && (
                        <>
                            <button
                                onClick={() => handleUpdateStatus('draft')}
                                className="bg-red-500 hover:bg-red-400 text-white px-3 py-2 sm:px-4 rounded text-sm font-bold flex items-center justify-center gap-2 transition-all flex-1 sm:flex-none min-w-[120px]"
                                title="Reject / Back to Draft"
                            >
                                <AlertCircle size={16} /> <span className="hidden sm:inline">Reject</span>
                                <span className="sm:hidden">Reject</span>
                            </button>
                            <button
                                onClick={() => handleUpdateStatus('approved')}
                                className="bg-green-600 hover:bg-green-500 text-white px-3 py-2 sm:px-4 rounded text-sm font-bold flex items-center justify-center gap-2 transition-all flex-1 sm:flex-none min-w-[120px]"
                                title="Approve"
                            >
                                <ShieldCheck size={16} /> <span className="hidden sm:inline">Approve</span>
                                <span className="sm:hidden">Approve</span>
                            </button>
                        </>
                    )}

                    {reviewStatus === 'approved' && (
                        <div className="px-3 py-2 bg-green-100 text-green-800 rounded font-bold text-sm flex items-center gap-2 border border-green-200">
                            <ShieldCheck size={16} /> Approved
                        </div>
                    )}

                    <button
                        onClick={saveReport}
                        disabled={saving}
                        className="bg-blue-600 hover:bg-blue-500 disabled:opacity-50 text-white px-3 py-2 sm:px-4 rounded text-sm font-bold flex items-center justify-center gap-2 transition-all flex-1 sm:flex-none min-w-[110px]"
                    >
                        {saving ? <UploadCloud size={16} className="animate-bounce" /> : <Save size={16} />}
                        {saving ? (saveStage === 'translating' ? 'Translating...' : 'Saving...') : 'Save'}
                    </button>
                    <button
                        onClick={handlePrint}
                        className="bg-[var(--color-accent)] hover:brightness-110 text-white px-3 py-2 sm:px-4 rounded text-sm font-bold flex items-center justify-center gap-2 transition-all flex-1 sm:flex-none min-w-[90px]"
                    >
                        <Printer size={16} /> Print / PDF
                    </button>
                </div>
            </div>

            {/* Main Report Wrapper - Adjusted for Split View Compatibility */}
            {/* The ReportTemplate now has its own split view, so we need to enable full width here and remove centralized scaling for desktop, keep mobile scaling? */}
            {/* Actually ReportTemplate is responsive (stacked on mobile, split on desktop). 
               So we should just let it be full width. */}

            <div className="report-editor-surface w-full block md:flex md:flex-1 md:min-h-0 md:justify-center overflow-x-visible overflow-y-visible md:overflow-x-auto md:overflow-y-hidden pb-0 print:pb-0 print:overflow-visible">
                {reportType === 'status' ? (
                    <StatusReportTemplate initialData={displayData as Partial<StatusReportData>} onDataChange={handleDataChange} />
                ) : reportType === 'departure' ? (
                    <DepartureReportTemplate initialData={displayData} onDataChange={handleDataChange} />
                ) : (
                    <ReportTemplate initialData={displayData} onDataChange={handleDataChange} />
                )}
            </div>
        </div>
    );
}
