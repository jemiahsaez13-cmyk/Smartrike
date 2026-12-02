import React, { useCallback, useEffect, useState } from 'react';
import { useFocusEffect } from '@react-navigation/native';
import { ActivityIndicator, Image, Platform, StyleSheet, ScrollView, TextInput, TouchableOpacity, View, Modal } from 'react-native';
import { Text, Surface } from 'react-native-paper';
import { MaterialCommunityIcons } from '@expo/vector-icons';
import * as DocumentPicker from 'expo-document-picker';
import * as FileSystem from 'expo-file-system/legacy';
import { useAppDispatch, useAppSelector } from '@/controllers/store';
import { fetchMyApplication, submitApplication, submitChangeOfUnit, resubmitDocument } from '@/controllers/slices/franchiseSlice';
import {
  REQUIRED_DOCUMENTS,
  FRANCHISE_FLOW,
  FRANCHISE_STATUS_LABEL,
  DOCUMENT_REVIEW_LABEL,
  FranchiseType,
  FranchiseDocument,
  docReviewStatus,
  anyDocumentRejected,
  FRANCHISE_RECORD_STATUS_LABEL,
  ChangeOfUnitStatus,
  formatLongDate,
  renewalStanding,
  SUCCESSOR_RELATIONSHIP_LABEL,
  SuccessorRelationship,
  SuccessionRequest,
  SuccessionDocumentKey,
  SUCCESSION_DOCUMENTS,
  mtopBilledAt,
  mtopBillingState,
  mtopDueDate,
} from '@/models/entities/Franchise';
import { FranchiseService } from '@/models/services/FranchiseService';
import { AdminMtopPaymentMethod } from '@/models/entities/AdminMtopPaymentMethod';
import { AdminMtopPaymentService } from '@/models/services/AdminMtopPaymentService';
import { supabase, isSupabaseConfigured } from '@/config/supabase';
import { colors, spacing, shadows, typography, radius, layout } from '@/views/styles/theme';
import { confirm, notify } from '@/utils/confirm';
import { Loading } from '@/views/components/common/Loading';
import { Button } from '@/views/components/common/Button';
import { Card } from '@/views/components/common/Card';
import { TricycleIcon } from '@/views/components/common/TricycleIcon';
import { MtopPaymentRecords } from '@/views/components/driver/MtopPaymentRecords';
import { pickImageDataUri } from '@/utils/pickImageDataUri';
import { SUPPORT } from '@/config/constants';
import { LICENSE_NUMBER_FORMAT, isValidDriverLicenseNumber, normalizeDriverLicenseNumber } from '@/utils/validationUtils';
import { TodaAssociation } from '@/models/entities/Toda';
import { TodaService } from '@/models/services/TodaService';

const franchiseService = new FranchiseService();
const todaService = new TodaService();

// ─────────────────────────────────────────────────────────────────────────────
// Payment method display (billing statement: how to pay, read-only)
// ─────────────────────────────────────────────────────────────────────────────
const METHOD_ICON: Record<string, string> = {
  gcash: 'cellphone',
  bank: 'bank-outline',
  face_to_face: 'map-marker-outline',
};
const METHOD_LABEL: Record<string, string> = {
  gcash: 'GCash',
  bank: 'Bank Transfer',
  face_to_face: 'Pay in Person',
};
const METHOD_COLOR: Record<string, string> = {
  gcash: '#0066FF',
  bank: '#2E7D32',
  face_to_face: '#E65100',
};

const paymentService = new AdminMtopPaymentService();

export const FranchiseScreen = () => {
  const dispatch = useAppDispatch();
  const { user } = useAppSelector((state) => state.auth);
  const { myApplication, loading, error: loadError } = useAppSelector((state) => state.franchise);
  const driver = user as any;
  const accountLicenseNumber = String(driver?.license_number || '').trim().toUpperCase();

  const [docs, setDocs] = useState<FranchiseDocument[]>(
    REQUIRED_DOCUMENTS.map((name) => ({
      name,
      uploaded: false,
      file_url: null,
      uploaded_at: null,
      review_status: 'pending' as const,
      review_remarks: null,
    }))
  );
  const accountPlate = String(driver?.vehicle_details?.plate_number || myApplication?.plate_number || '').trim().toUpperCase();
  // Read-only: a renewal keeps the body number of the franchise it renews; new
  // applications get theirs from the administrator when the MTOP is issued.
  const [bodyNumber, setBodyNumber] = useState<string>('');
  const [registeredTodas, setRegisteredTodas] = useState<TodaAssociation[]>([]);
  const [selectedToda, setSelectedToda] = useState('');
  const [showTodaPicker, setShowTodaPicker] = useState(false);
  const [loadingTodas, setLoadingTodas] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [renewalMode, setRenewalMode] = useState(false);

  useEffect(() => {
    let active = true;
    setLoadingTodas(true);
    todaService.listAll()
      .then((rows) => {
        if (!active) return;
        // The application dropdown mirrors every TODA registered through
        // TODA Management. Status remains visible so the driver can identify
        // the exact association recorded on the submitted certificate.
        const available = rows;
        setRegisteredTodas(available);
        const preferred = myApplication?.toda || driver?.toda_membership || '';
        setSelectedToda((current) => current || (available.some((row) => row.name === preferred) ? preferred : ''));
      })
      .catch(() => {
        if (active) setRegisteredTodas([]);
      })
      .finally(() => {
        if (active) setLoadingTodas(false);
      });
    return () => { active = false; };
  }, [driver?.toda_membership, myApplication?.toda]);

  // Change of Unit modal state
  const [showCouModal, setShowCouModal]     = useState(false);
  const [couUnitType, setCouUnitType]       = useState<'sidecar' | 'motor' | 'both'>('sidecar');
  const [couNewPlate, setCouNewPlate]       = useState('');
  const [couNewBody, setCouNewBody]         = useState('');
  const [couOrNumber, setCouOrNumber]       = useState('');
  const [couCrNumber, setCouCrNumber]       = useState('');
  const [couVehicleMake, setCouVehicleMake] = useState('');
  const [couVehicleModel, setCouVehicleModel] = useState('');
  const [couOrImage, setCouOrImage]         = useState('');
  const [couCrImage, setCouCrImage]         = useState('');
  const [couUnitImage, setCouUnitImage]     = useState('');
  const [couSubmitting, setCouSubmitting]   = useState(false);

  // Succession request (holder asks the admin to pass the MTOP on)
  const [successionRequest, setSuccessionRequest] = useState<SuccessionRequest | null>(null);
  const [showSuccessionModal, setShowSuccessionModal] = useState(false);
  const [successorHasAccount, setSuccessorHasAccount] = useState<boolean | null>(null);
  const [successorName, setSuccessorName] = useState('');
  const [successorEmail, setSuccessorEmail] = useState('');
  const [successorPhone, setSuccessorPhone] = useState('');
  const [successorLicense, setSuccessorLicense] = useState('');
  const successorLicenseValid = isValidDriverLicenseNumber(successorLicense);
  const [successionRelationship, setSuccessionRelationship] = useState<SuccessorRelationship>('child');
  const [successionReason, setSuccessionReason] = useState('');
  const [successionDocs, setSuccessionDocs] = useState<Partial<Record<SuccessionDocumentKey, string>>>({});
  const [successionSubmitting, setSuccessionSubmitting] = useState(false);
  const [successionReuploading, setSuccessionReuploading] = useState<SuccessionDocumentKey | null>(null);
  const successionDocsReady = SUCCESSION_DOCUMENTS.every((doc) => !doc.required || !!successionDocs[doc.key]);

  const issuedFranchiseId = myApplication?.status === 'issued' ? myApplication.id : null;
  useEffect(() => {
    if (!issuedFranchiseId) {
      setSuccessionRequest(null);
      return;
    }
    let active = true;
    franchiseService
      .getLatestSuccessionRequest(issuedFranchiseId)
      .then((request) => { if (active) setSuccessionRequest(request); })
      .catch(() => { if (active) setSuccessionRequest(null); });
    return () => { active = false; };
  }, [issuedFranchiseId]);

  const handleSuccessionSubmit = async () => {
    if (!myApplication) return;
    // Drop the sheet right away so it never blocks the screen while sending.
    setShowSuccessionModal(false);
    setSuccessionSubmitting(true);
    try {
      const request = await franchiseService.requestSuccession({
        franchiseId: myApplication.id,
        hasAccount: !!successorHasAccount,
        successorName,
        successorEmail,
        successorPhone,
        successorLicense,
        relationship: successionRelationship,
        reason: successionReason,
        documents: SUCCESSION_DOCUMENTS
          .filter((doc) => !!successionDocs[doc.key])
          .map((doc) => ({ key: doc.key, file_url: successionDocs[doc.key]! })),
      });
      setSuccessionRequest(request);
      setSuccessionDocs({});
      setSuccessorHasAccount(null);
      setSuccessorName('');
      setSuccessorEmail('');
      setSuccessorPhone('');
      setSuccessorLicense('');
      setSuccessionReason('');
      await notify('Request sent', `Your succession request to ${request.successor_name} was sent to the administrator for review.`);
    } catch (error: any) {
      await notify('Could not send request', error?.message || 'Please try again.');
      // Reopen with the typed details intact so the driver can fix them.
      setShowSuccessionModal(true);
    } finally {
      setSuccessionSubmitting(false);
    }
  };

  const pickSuccessionDoc = async (key: SuccessionDocumentKey) => {
    try {
      const img = await pickImageDataUri();
      if (img) setSuccessionDocs((prev) => ({ ...prev, [key]: img }));
    } catch (error: any) {
      void notify('Could not attach photo', error?.message || 'Please try again.');
    }
  };

  // Replaces a document the administrator rejected on a pending request.
  const reuploadSuccessionDoc = async (key: SuccessionDocumentKey) => {
    if (!successionRequest) return;
    let img: string | null = null;
    try {
      img = await pickImageDataUri();
    } catch (error: any) {
      void notify('Could not attach photo', error?.message || 'Please try again.');
      return;
    }
    if (!img) return;
    setSuccessionReuploading(key);
    try {
      setSuccessionRequest(await franchiseService.reuploadSuccessionDocument(successionRequest.id, key, img));
      await notify('Document sent', 'The corrected copy was sent to the administrator for review.');
    } catch (error: any) {
      await notify('Could not upload', error?.message || 'Please try again.');
    } finally {
      setSuccessionReuploading(null);
    }
  };

  // Live payment methods — used by the payment summary card when
  // selected_payment_methods was not saved on the application yet.
  const [livePaymentMethods, setLivePaymentMethods] = useState<AdminMtopPaymentMethod[]>([]);
  const [loadingLiveMethods, setLoadingLiveMethods] = useState(false);

  // GCash / online proof submission state.
  const [showProofModal, setShowProofModal] = useState(false);
  const [proofChosenMethod, setProofChosenMethod] = useState<AdminMtopPaymentMethod | null>(null);
  const [proofReference, setProofReference] = useState('');
  const [proofImageUri, setProofImageUri] = useState<string | null>(null);
  const [submittingProof, setSubmittingProof] = useState(false);

  useEffect(() => {
    if (myApplication?.status !== 'payment') return;
    const stored: AdminMtopPaymentMethod[] =
      (myApplication.selected_payment_methods as AdminMtopPaymentMethod[] | null | undefined) ?? [];
    if (stored.length > 0) {
      setLivePaymentMethods(stored);
      return;
    }
    // selected_payment_methods is empty — fetch the admin's live configuration
    setLoadingLiveMethods(true);
    paymentService
      .listEnabledMethods()
      .then((list) => setLivePaymentMethods(list))
      .catch(() => setLivePaymentMethods([]))
      .finally(() => setLoadingLiveMethods(false));
  }, [myApplication?.status, myApplication?.selected_payment_methods]);

  const handleSubmitProof = async () => {
    if (!myApplication || !proofChosenMethod || !proofImageUri) return;
    setShowProofModal(false);
    setSubmittingProof(true);
    try {
      await franchiseService.submitPaymentProof(myApplication.id, {
        chosenMethod: proofChosenMethod,
        reference: proofReference,
        proofUrl: proofImageUri,
      });
      setProofChosenMethod(null);
      setProofReference('');
      setProofImageUri(null);
      await notify('Proof submitted', 'Your payment screenshot was sent to the administrator for verification. You will get a notification once it is confirmed.');
      if (user?.id) dispatch(fetchMyApplication(user.id));
    } catch (error: any) {
      setShowProofModal(true);
      await notify('Could not submit proof', typeof error === 'string' ? error : error?.message || 'Please try again.');
    } finally {
      setSubmittingProof(false);
    }
  };

  // Every time the tab opens, so an admin change (e.g. a new TODA, 094) shows
  // even when realtime is off. The loader only shows on the first load.
  useFocusEffect(useCallback(() => {
    if (user?.id) dispatch(fetchMyApplication(user.id));
  }, [user?.id, dispatch]));

  // Live sync: the moment the admin approves/rejects a document or advances
  // the application, this screen updates — no refresh needed.
  useEffect(() => {
    if (!isSupabaseConfigured || !user?.id) return;
    let channel: any;
    try {
      channel = supabase
        .channel(`franchise_${user.id}`)
        .on(
          'postgres_changes',
          { event: '*', schema: 'public', table: 'franchise_applications', filter: `driver_id=eq.${user.id}` },
          () => dispatch(fetchMyApplication(user.id))
        )
        .subscribe();
    } catch {
      /* realtime unavailable — screen still refreshes on focus */
    }
    return () => {
      try {
        if (channel) supabase.removeChannel(channel);
      } catch {
        /* noop */
      }
    };
  }, [user?.id, dispatch]);

  // Pick a real file (image or PDF) and attach it as a data URI so the admin
  // can actually view what was submitted. Re-tapping a row replaces the file.
  // Opens the picker and returns the chosen file as a data URI (or null when
  // cancelled / rejected for size). Shared by the form and the re-upload flow.
  const pickDocumentFile = async (): Promise<{ dataUri: string; name: string | null } | null> => {
      const res = await DocumentPicker.getDocumentAsync({
        type: ['image/*', 'application/pdf'],
        copyToCacheDirectory: true,
        multiple: false,
      });
      if (res.canceled || !res.assets?.length) return null;
      const asset = res.assets[0];
      if ((asset.size ?? 0) > 2_500_000) {
        void notify('File too large', 'Please choose a file under 2.5 MB — a clear photo or a compressed PDF.');
        return null;
      }
      const mime =
        asset.mimeType || (asset.name?.toLowerCase().endsWith('.pdf') ? 'application/pdf' : 'image/jpeg');
      let dataUri: string;
      if (asset.uri.startsWith('data:')) {
        dataUri = asset.uri;
      } else if (Platform.OS === 'web') {
        const blob = await (await fetch(asset.uri)).blob();
        dataUri = await new Promise<string>((resolve, reject) => {
          const reader = new FileReader();
          reader.onload = () => resolve(String(reader.result));
          reader.onerror = reject;
          reader.readAsDataURL(blob);
        });
      } else {
        const base64 = await FileSystem.readAsStringAsync(asset.uri, {
          encoding: FileSystem.EncodingType.Base64,
        });
        dataUri = `data:${mime};base64,${base64}`;
      }
      return { dataUri, name: asset.name ?? null };
  };

  const pickDoc = async (idx: number) => {
    try {
      const picked = await pickDocumentFile();
      if (!picked) return;
      const { dataUri } = picked;
      setDocs((prev) =>
        prev.map((d, i) =>
          i === idx
            ? {
                ...d,
                uploaded: true,
                uploaded_at: new Date().toISOString(),
                file_url: dataUri,
                file_name: picked.name,
                review_status: 'pending' as const,
                review_remarks: null,
              }
            : d
        )
      );
    } catch {
      void notify('Could not attach file', 'Please try again.');
    }
  };

  // Replaces a document the admin rejected while the application is still in
  // review. Goes through an RPC because drivers cannot edit review fields.
  const [reuploading, setReuploading] = useState<string | null>(null);
  const reuploadDoc = async (docName: string) => {
    if (!myApplication || reuploading) return;
    try {
      const picked = await pickDocumentFile();
      if (!picked) return;
      setReuploading(docName);
      await dispatch(resubmitDocument({
        id: myApplication.id,
        documentName: docName,
        fileUrl: picked.dataUri,
        fileName: picked.name,
      })).unwrap();
      void notify('Document re-uploaded', `${docName} was sent back to the administrator for review.`);
    } catch (error: any) {
      void notify('Could not re-upload', typeof error === 'string' ? error : error?.message || 'Please try again.');
    } finally {
      setReuploading(null);
    }
  };
  const canReupload = !!myApplication
    && (myApplication.status === 'submitted' || myApplication.status === 'document_verification')
    && !myApplication.documents_verified_at;

  const allUploaded = docs.every((d) => d.uploaded);

  const handleSubmit = async (type: FranchiseType) => {
    const normalizedPlate = accountPlate;
    const carriedBodyNumber = type === 'renewal'
      ? (bodyNumber || myApplication?.body_number || '').trim().toUpperCase() || null
      : null;
    if (!accountLicenseNumber || !normalizedPlate || !selectedToda) {
      void notify('Incomplete application', 'License Number, Plate Number, and TODA are required.');
      return;
    }
    if (!allUploaded) {
      void notify('Incomplete', 'Please upload all required documents first.');
      return;
    }
    setSubmitting(true);
    try {
      await dispatch(
        submitApplication({
          driver_id: user!.id,
          driver_name: user!.name,
          license_number: accountLicenseNumber,
          toda: selectedToda,
          plate_number: normalizedPlate,
          body_number: carriedBodyNumber,
          type,
          documents: docs,
          fees: 1500,
          remarks: null,
        })
      ).unwrap();
      setRenewalMode(false);
      await notify(
        type === 'renewal' ? 'Renewal Submitted' : 'Submitted',
        type === 'renewal'
          ? 'Your updated requirements were sent to the administrator for renewal review.'
          : 'Your franchise application has been submitted for review.'
      );
    } catch (error: any) {
      await notify('Error', typeof error === 'string' ? error : error?.message || 'Failed to submit application.');
    } finally {
      setSubmitting(false);
    }
  };

  const handleRenew = async () => {
    if (myApplication) {
      if (myApplication.franchise_status === 'terminated') {
        void notify('MTOP terminated', 'This MTOP was terminated because it was not renewed within 3 years after it expired. Submit a new franchise application instead.');
        return;
      }
    }
    const renewedTo = myApplication ? renewalStanding(myApplication).renewedExpiry : null;
    const yes = await confirm('Renew Franchise', `You must upload new, updated copies of all MTOP requirements.${renewedTo ? ` Once the administrator approves the renewal, your MTOP is valid until ${formatLongDate(renewedTo)} (3 years added to your current expiry).` : ''} Continue?`, {
      confirmText: 'Continue',
      cancelText: 'Cancel',
    });
    if (yes) {
      setDocs(REQUIRED_DOCUMENTS.map((name) => ({
        name,
        uploaded: false,
        file_url: null,
        uploaded_at: null,
        review_status: 'pending' as const,
        review_remarks: null,
      })));
      setBodyNumber(myApplication?.body_number || driver?.vehicle_details?.body_number || '');
      setRenewalMode(true);
    }
  };

  const handleCouSubmit = async () => {
    if (!myApplication) return;
    setCouSubmitting(true);
    try {
      await dispatch(
        submitChangeOfUnit({
          id: myApplication.id,
          unitType: couUnitType,
          newPlate: couNewPlate,
          newBody: couNewBody,
          orNumber: couOrNumber,
          crNumber: couCrNumber,
          vehicleMake: couVehicleMake,
          vehicleModel: couVehicleModel,
          orImage: couOrImage || null,
          crImage: couCrImage || null,
          unitImage: couUnitImage || null,
        })
      ).unwrap();
      setShowCouModal(false);
      setCouUnitType('sidecar');
      setCouNewPlate('');
      setCouNewBody('');
      setCouOrNumber('');
      setCouCrNumber('');
      setCouVehicleMake('');
      setCouVehicleModel('');
      setCouOrImage('');
      setCouCrImage('');
      setCouUnitImage('');
      await notify('Request Submitted', 'Your Change of Unit request has been submitted for admin review.');
    } catch (err: any) {
      await notify('Submission Failed', typeof err === 'string' ? err : err?.message || 'Could not submit the Change of Unit request.');
    } finally {
      setCouSubmitting(false);
    }
  };

  if (loading && !myApplication) return <Loading message="Loading franchise records..." />;

  // Never fall through to the application form when we simply could not load
  // the driver's existing record — that is how duplicates were created.
  if (loadError && !myApplication) {
    return (
      <View style={[styles.container, { justifyContent: 'center', padding: spacing.xl }]}>
        <Text style={[styles.sectionTitle, { textAlign: 'center' }]}>Could not load your MTOP record</Text>
        <Text style={[styles.remarkText, { textAlign: 'center', marginBottom: spacing.lg }]}>
          {loadError || 'Check your internet connection and try again.'}
        </Text>
        <Button variant="primary" onPress={() => { if (user?.id) dispatch(fetchMyApplication(user.id)); }}>
          Try again
        </Button>
      </View>
    );
  }

  const isActive = myApplication?.status === 'issued';
  const recordStatus = myApplication?.franchise_status || 'active';
  const recordStatusLabel = FRANCHISE_RECORD_STATUS_LABEL[recordStatus];
  const inProgress =
    myApplication &&
    myApplication.status !== 'issued' &&
    myApplication.status !== 'rejected';

  const Header = ({ subtitle }: { subtitle: string }) => (
    <View style={styles.header}>
      <Text style={styles.headerTitle}>Franchise (MTOP)</Text>
      <Text style={styles.headerSubtitle}>{subtitle}</Text>
    </View>
  );

  // --- Active MTOP ---
  if (isActive && !renewalMode) {
    const standing = renewalStanding(myApplication!);
    const renewalNotice = recordStatus === 'terminated'
      ? { icon: 'close-octagon-outline', fg: colors.error, bg: colors.errorLight, title: 'MTOP terminated',
          body: 'Not renewed within 3 years after it expired. Submit a new franchise application to operate again.' }
      : recordStatus === 'expired'
      ? { icon: 'calendar-remove-outline', fg: colors.error, bg: colors.errorLight, title: 'MTOP expired',
          body: `Expired on ${formatLongDate(standing.expiryDate)}. You cannot go online until it is renewed. Renew now; once approved, it is valid until ${formatLongDate(standing.renewedExpiry)}.${standing.terminationDate ? ` It is terminated if not renewed by ${formatLongDate(standing.terminationDate)}.` : ''}` }
      : recordStatus === 'suspended'
      ? { icon: 'pause-octagon-outline', fg: '#B42318', bg: '#FEF0C7', title: 'MTOP suspended',
          body: 'You cannot go online while the MTOP is suspended. Contact the FEDTODAB office for details.' }
      : standing.dueSoon
      ? { icon: 'timer-sand', fg: '#9A6700', bg: colors.warningLight, title: 'MTOP expiring soon',
          body: `Expires on ${formatLongDate(standing.expiryDate)}${standing.daysToExpiry !== null ? ` (${standing.daysToExpiry} day${standing.daysToExpiry === 1 ? '' : 's'} left)` : ''}. Renew now; once approved, it is valid until ${formatLongDate(standing.renewedExpiry)}.` }
      : { icon: 'check-decagram-outline', fg: colors.primary, bg: colors.primaryLight, title: `Valid until ${formatLongDate(standing.expiryDate)}`,
          body: `You can renew any time. Once approved, 3 years are added to your expiry: valid until ${formatLongDate(standing.renewedExpiry)}.` };
    return (
      <View style={styles.container}>
        <Header subtitle={`Operational status: ${recordStatusLabel}`} />
        <ScrollView contentContainerStyle={styles.content} showsVerticalScrollIndicator={false}>
          <Surface style={styles.mtopCard} elevation={0}>
            <View style={styles.mtopHeader}>
              <View style={styles.mtopBrand}>
                <View style={styles.mtopLogo}>
                  <TricycleIcon size={24} color="#fff" />
                </View>
                <Text style={styles.mtopBrandText}>FEDTODAB MTOP</Text>
              </View>
              <View style={[styles.activeBadge, recordStatus !== 'active' && { backgroundColor: recordStatus === 'expired' || recordStatus === 'terminated' ? colors.error : colors.warning }]}>
                <Text style={styles.activeBadgeText}>{recordStatusLabel.toUpperCase()}</Text>
              </View>
            </View>

            <View style={styles.mtopBody}>
              <Text style={styles.mtopLabel}>MTOP NUMBER</Text>
              <Text style={styles.mtopNumber}>{myApplication?.mtop_number}</Text>

              <View style={styles.mtopGrid}>
                <View style={styles.mtopItem}>
                  <Text style={styles.mtopLabel}>OPERATOR</Text>
                  <Text style={styles.mtopValue}>{myApplication?.current_holder_name || myApplication?.driver_name}</Text>
                </View>
                <View style={styles.mtopItem}>
                  <Text style={styles.mtopLabel}>PLATE</Text>
                  <Text style={styles.mtopValue}>{myApplication?.plate_number}</Text>
                </View>
              </View>

              <View style={styles.mtopGrid}>
                <View style={styles.mtopItem}>
                  <Text style={styles.mtopLabel}>DATE ISSUED</Text>
                  <Text style={styles.mtopValue}>{formatLongDate(standing.issuedAt)}</Text>
                </View>
                <View style={styles.mtopItem}>
                  <Text style={styles.mtopLabel}>EXPIRES</Text>
                  <Text style={styles.mtopValue}>{formatLongDate(standing.expiryDate)}</Text>
                </View>
              </View>

              <View style={styles.mtopDivider} />

              <View style={styles.mtopFooter}>
                <View>
                  <Text style={styles.mtopLabel}>TODA</Text>
                  <Text style={styles.mtopValue}>{myApplication?.toda}</Text>
                </View>
                <View>
                  <Text style={styles.mtopLabel}>BODY NO.</Text>
                  <Text style={styles.mtopValue}>{myApplication?.body_number || 'Unassigned'}</Text>
                </View>
                <MaterialCommunityIcons name="shield-check" size={24} color={colors.secondary} />
              </View>
            </View>
          </Surface>

          <View style={[styles.renewalBanner, { backgroundColor: renewalNotice.bg }]}>
            <MaterialCommunityIcons name={renewalNotice.icon as any} size={20} color={renewalNotice.fg} />
            <View style={{ flex: 1 }}>
              <Text style={[styles.renewalBannerTitle, { color: renewalNotice.fg }]}>{renewalNotice.title}</Text>
              <Text style={styles.renewalBannerText}>{renewalNotice.body}</Text>
            </View>
          </View>

          {recordStatus !== 'terminated' && recordStatus !== 'transferred' ? (
            <Button
              variant="outline"
              onPress={handleRenew}
              disabled={!standing.canRenew}
              style={styles.renewBtn}
            >
              <MaterialCommunityIcons name="autorenew" size={18} color={standing.canRenew ? colors.primary : colors.textMuted} style={{ marginRight: 8 }} />
              Renew MTOP
            </Button>
          ) : null}

          {/* ── Change of Unit ── */}
          {recordStatus !== 'terminated' && recordStatus !== 'transferred' ? (() => {
            const couStatus = myApplication?.cou_status as ChangeOfUnitStatus | null | undefined;
            const couColor  = couStatus === 'approved' ? colors.success
                            : couStatus === 'rejected' ? colors.error
                            : couStatus === 'pending'  ? colors.warning
                            : undefined;
            return (
              <>
                {couStatus ? (
                  <View style={styles.couChipRow}>
                    <View style={[styles.couChip, { backgroundColor: couColor + '22' }]}>
                      <MaterialCommunityIcons
                        name={couStatus === 'approved' ? 'check-circle' : couStatus === 'rejected' ? 'close-circle' : 'clock-outline'}
                        size={15}
                        color={couColor}
                        style={{ marginRight: 5 }}
                      />
                      <Text style={[styles.couChipText, { color: couColor }]}>
                        {couStatus === 'pending'  ? 'Change of Unit: Pending Review'
                       : couStatus === 'approved' ? 'Change of Unit: Approved'
                       : 'Change of Unit: Rejected'}
                      </Text>
                    </View>
                    {couStatus === 'rejected' && myApplication?.cou_rejection_reason ? (
                      <Text style={styles.couRejectReason}>Reason: {myApplication.cou_rejection_reason}</Text>
                    ) : null}
                  </View>
                ) : null}

                {couStatus !== 'pending' ? (
                  <TouchableOpacity
                    style={styles.couBtn}
                    onPress={() => setShowCouModal(true)}
                    activeOpacity={0.8}
                  >
                    <MaterialCommunityIcons name="swap-horizontal" size={18} color={colors.accent} />
                    <Text style={styles.couBtnText}>
                      {couStatus === 'rejected' ? 'Re-submit Change of Unit' : 'Request Change of Unit'}
                    </Text>
                  </TouchableOpacity>
                ) : null}
              </>
            );
          })() : null}

          {/* ── Succession ── */}
          {recordStatus !== 'terminated' && recordStatus !== 'transferred' ? (() => {
            const status = successionRequest?.status;
            const tone = status === 'pending' ? colors.warning : status === 'rejected' ? colors.error : colors.success;
            return (
              <>
                {status === 'pending' || status === 'rejected' ? (
                  <View style={styles.couChipRow}>
                    <View style={[styles.couChip, { backgroundColor: tone + '22' }]}>
                      <MaterialCommunityIcons
                        name={status === 'pending' ? 'clock-outline' : 'close-circle'}
                        size={15}
                        color={tone}
                        style={{ marginRight: 5 }}
                      />
                      <Text style={[styles.couChipText, { color: tone }]}>
                        {status === 'pending'
                          ? `Succession to ${successionRequest!.successor_name}: Pending Review`
                          : `Succession to ${successionRequest!.successor_name}: Rejected`}
                      </Text>
                    </View>
                    {status === 'rejected' && successionRequest?.rejection_reason ? (
                      <Text style={styles.couRejectReason}>Reason: {successionRequest.rejection_reason}</Text>
                    ) : null}
                    {status === 'pending' && (successionRequest?.documents?.length ?? 0) > 0 ? (
                      <View style={styles.successionDocList}>
                        {successionRequest!.documents!.map((doc) => {
                          const docTone = doc.review_status === 'approved' ? colors.success
                            : doc.review_status === 'rejected' ? colors.error : colors.warning;
                          return (
                            <View key={doc.key} style={styles.successionDocRow}>
                              <MaterialCommunityIcons
                                name={doc.review_status === 'approved' ? 'check-circle' : doc.review_status === 'rejected' ? 'close-circle' : 'clock-outline'}
                                size={16}
                                color={docTone}
                              />
                              <View style={{ flex: 1 }}>
                                <Text style={styles.successionDocName}>{doc.label}</Text>
                                <Text style={[styles.successionDocStatus, { color: docTone }]}>
                                  {DOCUMENT_REVIEW_LABEL[doc.review_status] ?? doc.review_status}
                                  {doc.review_status === 'rejected' && doc.review_remarks ? ` · ${doc.review_remarks}` : ''}
                                </Text>
                                {doc.review_status === 'rejected' ? (
                                  <TouchableOpacity
                                    onPress={() => reuploadSuccessionDoc(doc.key)}
                                    disabled={!!successionReuploading}
                                    style={styles.successionReupload}
                                    activeOpacity={0.8}
                                  >
                                    {successionReuploading === doc.key ? (
                                      <ActivityIndicator size="small" color={colors.accent} />
                                    ) : (
                                      <MaterialCommunityIcons name="camera-retake-outline" size={15} color={colors.accent} />
                                    )}
                                    <Text style={styles.successionReuploadText}>Upload corrected copy</Text>
                                  </TouchableOpacity>
                                ) : null}
                              </View>
                            </View>
                          );
                        })}
                      </View>
                    ) : null}
                  </View>
                ) : null}

                {status !== 'pending' ? (
                  <TouchableOpacity
                    style={styles.couBtn}
                    onPress={() => setShowSuccessionModal(true)}
                    activeOpacity={0.8}
                  >
                    <MaterialCommunityIcons name="account-switch-outline" size={18} color={colors.accent} />
                    <Text style={styles.couBtnText}>Request Succession</Text>
                  </TouchableOpacity>
                ) : null}
              </>
            );
          })() : null}

          {/* ── Succession Modal ── */}
          <Modal
            visible={showSuccessionModal}
            animationType="slide"
            transparent
            onRequestClose={() => setShowSuccessionModal(false)}
          >
            <View style={couModalStyles.overlay}>
              <View style={couModalStyles.sheet}>
                <View style={couModalStyles.header}>
                  <Text style={couModalStyles.title}>Request Succession</Text>
                  <TouchableOpacity onPress={() => setShowSuccessionModal(false)} style={couModalStyles.closeBtn}>
                    <MaterialCommunityIcons name="close" size={22} color={colors.text} />
                  </TouchableOpacity>
                </View>
                <ScrollView contentContainerStyle={couModalStyles.body} showsVerticalScrollIndicator={false} keyboardShouldPersistTaps="handled">
                  <Text style={couModalStyles.hint}>
                    Pass your MTOP to a family member. The administrator reviews the request, selects your successor's driver account, and records the transfer.
                  </Text>

                  <Text style={couModalStyles.label}>DOES YOUR SUCCESSOR HAVE A SMART TRIKE ACCOUNT?</Text>
                  <View style={couModalStyles.typeRow}>
                    {([true, false] as const).map((answer) => (
                      <TouchableOpacity
                        key={String(answer)}
                        style={[couModalStyles.typeOption, successorHasAccount === answer && couModalStyles.typeOptionActive]}
                        onPress={() => setSuccessorHasAccount(answer)}
                      >
                        <MaterialCommunityIcons
                          name={answer ? 'account-check-outline' : 'account-off-outline'}
                          size={20}
                          color={successorHasAccount === answer ? '#fff' : colors.primary}
                        />
                        <Text style={[couModalStyles.typeOptionText, successorHasAccount === answer && { color: '#fff' }]}>
                          {answer ? 'Yes' : 'No'}
                        </Text>
                      </TouchableOpacity>
                    ))}
                  </View>

                  {successorHasAccount !== null ? (
                    <>
                      <Text style={couModalStyles.label}>SUCCESSOR'S FULL NAME</Text>
                      <TextInput
                        style={couModalStyles.input}
                        value={successorName}
                        onChangeText={setSuccessorName}
                        placeholder="e.g. Juan Dela Cruz Jr."
                        placeholderTextColor={colors.textMuted}
                        autoCapitalize="words"
                        maxLength={255}
                      />

                      <Text style={couModalStyles.label}>SUCCESSOR'S DRIVER'S LICENSE NO.</Text>
                      <TextInput
                        style={couModalStyles.input}
                        value={successorLicense}
                        onChangeText={setSuccessorLicense}
                        onBlur={() => setSuccessorLicense((value) => (value.trim() ? normalizeDriverLicenseNumber(value) : value))}
                        placeholder="e.g. A01-23-456789"
                        placeholderTextColor={colors.textMuted}
                        autoCapitalize="characters"
                        autoCorrect={false}
                        maxLength={20}
                      />
                      {successorLicense.trim() && !successorLicenseValid ? (
                        <Text style={[couModalStyles.hint, { color: colors.error }]}>{LICENSE_NUMBER_FORMAT}</Text>
                      ) : null}
                    </>
                  ) : null}

                  {successorHasAccount === true ? (
                    <>
                      <Text style={couModalStyles.label}>EMAIL THEY USE IN THE APP</Text>
                      <TextInput
                        style={couModalStyles.input}
                        value={successorEmail}
                        onChangeText={setSuccessorEmail}
                        placeholder="e.g. juan.delacruz@gmail.com"
                        placeholderTextColor={colors.textMuted}
                        autoCapitalize="none"
                        autoCorrect={false}
                        keyboardType="email-address"
                        maxLength={255}
                      />
                    </>
                  ) : null}

                  {successorHasAccount === false ? (
                    <>
                      <Text style={couModalStyles.label}>CONTACT NUMBER <Text style={couModalStyles.labelOptional}>(optional)</Text></Text>
                      <TextInput
                        style={couModalStyles.input}
                        value={successorPhone}
                        onChangeText={setSuccessorPhone}
                        placeholder="e.g. 0917 123 4567"
                        placeholderTextColor={colors.textMuted}
                        keyboardType="phone-pad"
                        maxLength={20}
                      />
                      <Text style={couModalStyles.hint}>
                        Your successor must sign up as a driver in Smart Trike before the administrator can approve the transfer.
                      </Text>
                    </>
                  ) : null}

                  <Text style={couModalStyles.label}>RELATIONSHIP TO YOU</Text>
                  <View style={[couModalStyles.typeRow, { flexWrap: 'wrap' }]}>
                    {(Object.keys(SUCCESSOR_RELATIONSHIP_LABEL) as SuccessorRelationship[]).map((value) => (
                      <TouchableOpacity
                        key={value}
                        style={[couModalStyles.typeOption, successionRelationship === value && couModalStyles.typeOptionActive]}
                        onPress={() => setSuccessionRelationship(value)}
                      >
                        <Text style={[couModalStyles.typeOptionText, successionRelationship === value && { color: '#fff' }]}>
                          {SUCCESSOR_RELATIONSHIP_LABEL[value]}
                        </Text>
                      </TouchableOpacity>
                    ))}
                  </View>

                  <Text style={couModalStyles.label}>REASON</Text>
                  <TextInput
                    style={[couModalStyles.input, { minHeight: 90, textAlignVertical: 'top' }]}
                    value={successionReason}
                    onChangeText={setSuccessionReason}
                    placeholder="e.g. Retirement due to health reasons"
                    placeholderTextColor={colors.textMuted}
                    multiline
                    maxLength={500}
                  />

                  {SUCCESSION_DOCUMENTS.map((doc) => {
                    const image = successionDocs[doc.key];
                    return (
                      <View key={doc.key}>
                        <Text style={couModalStyles.label}>
                          {doc.label.toUpperCase()}{' '}
                          {doc.required ? null : <Text style={couModalStyles.labelOptional}>(optional)</Text>}
                        </Text>
                        <TouchableOpacity
                          style={couModalStyles.imagePicker}
                          onPress={() => pickSuccessionDoc(doc.key)}
                          activeOpacity={0.8}
                        >
                          {image ? (
                            <Image source={{ uri: image }} style={couModalStyles.imagePreview} resizeMode="cover" />
                          ) : (
                            <View style={couModalStyles.imagePickerPlaceholder}>
                              <MaterialCommunityIcons name="camera-plus-outline" size={24} color={colors.primary} />
                              <Text style={couModalStyles.imagePickerText}>Tap to attach photo</Text>
                              <Text style={couModalStyles.hint}>{doc.hint}</Text>
                            </View>
                          )}
                        </TouchableOpacity>
                        {image ? (
                          <TouchableOpacity
                            onPress={() => setSuccessionDocs((prev) => ({ ...prev, [doc.key]: undefined }))}
                            style={couModalStyles.removeImageBtn}
                          >
                            <MaterialCommunityIcons name="close-circle" size={15} color={colors.error} />
                            <Text style={couModalStyles.removeImageText}>Remove photo</Text>
                          </TouchableOpacity>
                        ) : null}
                      </View>
                    );
                  })}

                  <Button
                    variant="primary"
                    onPress={handleSuccessionSubmit}
                    loading={successionSubmitting}
                    disabled={
                      successorHasAccount === null
                      || successorName.trim().length < 2
                      || !successorLicenseValid
                      || (successorHasAccount && !successorEmail.trim())
                      || successionReason.trim().length < 3
                      || !successionDocsReady
                      || successionSubmitting
                    }
                    style={couModalStyles.submitBtn}
                  >
                    Send Request
                  </Button>
                </ScrollView>
              </View>
            </View>
          </Modal>

          {/* ── Change of Unit Modal ── */}
          <Modal
            visible={showCouModal}
            animationType="slide"
            transparent
            onRequestClose={() => setShowCouModal(false)}
          >
            <View style={couModalStyles.overlay}>
              <View style={couModalStyles.sheet}>
                <View style={couModalStyles.header}>
                  <Text style={couModalStyles.title}>Change of Unit Request</Text>
                  <TouchableOpacity onPress={() => setShowCouModal(false)} style={couModalStyles.closeBtn}>
                    <MaterialCommunityIcons name="close" size={22} color={colors.text} />
                  </TouchableOpacity>
                </View>
                <ScrollView contentContainerStyle={couModalStyles.body} showsVerticalScrollIndicator={false}>
                  <Text style={couModalStyles.hint}>
                    Submit details of your replacement tricycle unit. The admin will verify and update your franchise records.
                  </Text>

                  <Text style={couModalStyles.label}>WHAT ARE YOU REPLACING?</Text>
                  <View style={couModalStyles.typeRow}>
                    {(['sidecar', 'motor', 'both'] as const).map((type) => (
                      <TouchableOpacity
                        key={type}
                        style={[couModalStyles.typeOption, couUnitType === type && couModalStyles.typeOptionActive]}
                        onPress={() => setCouUnitType(type)}
                      >
                        <MaterialCommunityIcons name={type === 'motor' ? 'motorbike' : type === 'both' ? 'swap-horizontal-bold' : 'rickshaw'} size={20} color={couUnitType === type ? '#fff' : colors.primary} />
                        <Text style={[couModalStyles.typeOptionText, couUnitType === type && { color: '#fff' }]}>{type === 'motor' ? 'Motor' : type === 'both' ? 'Both' : 'Sidecar'}</Text>
                      </TouchableOpacity>
                    ))}
                  </View>

                  {couUnitType !== 'sidecar' ? <>
                  <Text style={couModalStyles.label}>MOTOR MANUFACTURER / MAKE</Text>
                  <TextInput style={couModalStyles.input} value={couVehicleMake} onChangeText={setCouVehicleMake} placeholder="e.g. Honda" placeholderTextColor={colors.textMuted} maxLength={100} />

                  <Text style={couModalStyles.label}>MOTOR MODEL</Text>
                  <TextInput style={couModalStyles.input} value={couVehicleModel} onChangeText={setCouVehicleModel} placeholder="e.g. TMX 125 Alpha" placeholderTextColor={colors.textMuted} maxLength={100} />

                  <Text style={couModalStyles.label}>NEW PLATE NUMBER</Text>
                  <TextInput
                    style={couModalStyles.input}
                    value={couNewPlate}
                    onChangeText={(v) => setCouNewPlate(v.toUpperCase())}
                    placeholder="e.g. XYZ-9876"
                    placeholderTextColor={colors.textMuted}
                    autoCapitalize="characters"
                    maxLength={20}
                  />
                  </> : null}

                  <Text style={couModalStyles.label}>{couUnitType === 'motor' ? 'NEW BODY / CHASSIS NUMBER' : 'NEW SIDECAR / BODY NUMBER'}</Text>
                  <TextInput
                    style={couModalStyles.input}
                    value={couNewBody}
                    onChangeText={(v) => setCouNewBody(v.toUpperCase())}
                    placeholder="e.g. BDY-00123"
                    placeholderTextColor={colors.textMuted}
                    autoCapitalize="characters"
                    maxLength={30}
                  />

                  {couUnitType !== 'sidecar' ? <>
                  <Text style={couModalStyles.label}>OR NUMBER (LTO Official Receipt)</Text>
                  <TextInput
                    style={couModalStyles.input}
                    value={couOrNumber}
                    onChangeText={setCouOrNumber}
                    placeholder="e.g. 00123456"
                    placeholderTextColor={colors.textMuted}
                    keyboardType="default"
                    maxLength={30}
                  />

                  <Text style={couModalStyles.label}>OR PHOTO <Text style={couModalStyles.labelOptional}>(optional)</Text></Text>
                  <TouchableOpacity
                    style={couModalStyles.imagePicker}
                    onPress={async () => {
                      try {
                        const img = await pickImageDataUri();
                        if (img) setCouOrImage(img);
                      } catch { void notify('Error', 'Could not pick image.'); }
                    }}
                    activeOpacity={0.8}
                  >
                    {couOrImage ? (
                      <Image source={{ uri: couOrImage }} style={couModalStyles.imagePreview} resizeMode="cover" />
                    ) : (
                      <View style={couModalStyles.imagePickerPlaceholder}>
                        <MaterialCommunityIcons name="camera-plus-outline" size={24} color={colors.primary} />
                        <Text style={couModalStyles.imagePickerText}>Tap to attach OR photo</Text>
                      </View>
                    )}
                  </TouchableOpacity>
                  {couOrImage ? (
                    <TouchableOpacity onPress={() => setCouOrImage('')} style={couModalStyles.removeImageBtn}>
                      <MaterialCommunityIcons name="close-circle" size={15} color={colors.error} />
                      <Text style={couModalStyles.removeImageText}>Remove photo</Text>
                    </TouchableOpacity>
                  ) : null}

                  <Text style={couModalStyles.label}>CR NUMBER (Certificate of Registration)</Text>
                  <TextInput
                    style={couModalStyles.input}
                    value={couCrNumber}
                    onChangeText={setCouCrNumber}
                    placeholder="e.g. 00654321"
                    placeholderTextColor={colors.textMuted}
                    keyboardType="default"
                    maxLength={30}
                  />

                  <Text style={couModalStyles.label}>CR PHOTO <Text style={couModalStyles.labelOptional}>(optional)</Text></Text>
                  <TouchableOpacity
                    style={couModalStyles.imagePicker}
                    onPress={async () => {
                      try {
                        const img = await pickImageDataUri();
                        if (img) setCouCrImage(img);
                      } catch { void notify('Error', 'Could not pick image.'); }
                    }}
                    activeOpacity={0.8}
                  >
                    {couCrImage ? (
                      <Image source={{ uri: couCrImage }} style={couModalStyles.imagePreview} resizeMode="cover" />
                    ) : (
                      <View style={couModalStyles.imagePickerPlaceholder}>
                        <MaterialCommunityIcons name="camera-plus-outline" size={24} color={colors.primary} />
                        <Text style={couModalStyles.imagePickerText}>Tap to attach CR photo</Text>
                      </View>
                    )}
                  </TouchableOpacity>
                  {couCrImage ? (
                    <TouchableOpacity onPress={() => setCouCrImage('')} style={couModalStyles.removeImageBtn}>
                      <MaterialCommunityIcons name="close-circle" size={15} color={colors.error} />
                      <Text style={couModalStyles.removeImageText}>Remove photo</Text>
                    </TouchableOpacity>
                  ) : null}
                  </> : null}

                  <Text style={couModalStyles.label}>UNIT PHOTO <Text style={couModalStyles.labelOptional}>(optional)</Text></Text>
                  <TouchableOpacity
                    style={couModalStyles.imagePicker}
                    onPress={async () => {
                      try {
                        const img = await pickImageDataUri();
                        if (img) setCouUnitImage(img);
                      } catch { void notify('Error', 'Could not pick image.'); }
                    }}
                    activeOpacity={0.8}
                  >
                    {couUnitImage ? (
                      <Image source={{ uri: couUnitImage }} style={couModalStyles.imagePreview} resizeMode="cover" />
                    ) : (
                      <View style={couModalStyles.imagePickerPlaceholder}>
                        <MaterialCommunityIcons name="camera-plus-outline" size={24} color={colors.primary} />
                        <Text style={couModalStyles.imagePickerText}>Tap to attach unit photo</Text>
                      </View>
                    )}
                  </TouchableOpacity>
                  {couUnitImage ? (
                    <TouchableOpacity onPress={() => setCouUnitImage('')} style={couModalStyles.removeImageBtn}>
                      <MaterialCommunityIcons name="close-circle" size={15} color={colors.error} />
                      <Text style={couModalStyles.removeImageText}>Remove photo</Text>
                    </TouchableOpacity>
                  ) : null}

                  <Button
                    variant="primary"
                    onPress={handleCouSubmit}
                    loading={couSubmitting}
                    disabled={!couNewBody.trim() || (couUnitType !== 'sidecar' && (!couNewPlate.trim() || !couOrNumber.trim() || !couCrNumber.trim() || !couVehicleMake.trim() || !couVehicleModel.trim()))}
                    style={couModalStyles.submitBtn}
                  >
                    Submit Request
                  </Button>
                </ScrollView>
              </View>
            </View>
          </Modal>

          {user?.id ? <MtopPaymentRecords driverId={user.id} refreshKey={`${myApplication?.id}:${myApplication?.updated_at}`} /> : null}

          <Text style={styles.note}>
            You can renew your MTOP any time. Each approved renewal adds 3 years to the current expiry date. An expired MTOP cannot go online, and it is terminated 3 years after expiry without renewal.
          </Text>
        </ScrollView>
      </View>
    );
  }

  // --- In-progress application: stepper ---
  if (inProgress) {
    const currentIdx = FRANCHISE_FLOW.indexOf(myApplication!.status);
    // Prefer stored methods; fall back to live-fetched ones (never hardcoded).
    const storedMethods: AdminMtopPaymentMethod[] =
      (myApplication!.selected_payment_methods as AdminMtopPaymentMethod[] | null | undefined) ?? [];
    const billedMethods: AdminMtopPaymentMethod[] =
      storedMethods.length > 0 ? storedMethods : livePaymentMethods;
    const isPaymentStep = myApplication!.status === 'payment';
    const billingState = mtopBillingState(myApplication!);
    const dueDate = mtopDueDate(myApplication!);
    const billedAt = mtopBilledAt(myApplication!);
    const billedOn = billedAt
      ? new Date(billedAt).toLocaleDateString(undefined, { month: 'long', day: 'numeric', year: 'numeric' })
      : '—';

    return (
      <View style={styles.container}>
        <Header subtitle={`Application ${myApplication!.type === 'renewal' ? '(Renewal)' : '(New)'} in review`} />
        <ScrollView contentContainerStyle={styles.content} showsVerticalScrollIndicator={false}>
          <Card variant="elevated" padding="lg" style={styles.statusCard}>
            <Text style={styles.statusBig}>{FRANCHISE_STATUS_LABEL[myApplication!.status]}</Text>
            <Text style={styles.statusSub}>Plate {myApplication!.plate_number} • ₱{myApplication!.fees} fees</Text>
          </Card>

          <View style={styles.stepper}>
            {FRANCHISE_FLOW.map((step, idx) => {
              const done = idx < currentIdx;
              const active = idx === currentIdx;
              const isPaymentNode = step === 'payment';
              const pendingReview = myApplication!.payment_review_status === 'pending_review';
              return (
                <View key={step} style={styles.step}>
                  <View style={styles.stepIndicatorCol}>
                    <View
                      style={[
                        styles.stepDot,
                        done && styles.stepDotDone,
                        active && styles.stepDotActive,
                      ]}
                    >
                      {done ? (
                        <MaterialCommunityIcons name="check" size={14} color="#fff" />
                      ) : (
                        <Text style={[styles.stepNum, active && { color: '#fff' }]}>{idx + 1}</Text>
                      )}
                    </View>
                    {idx < FRANCHISE_FLOW.length - 1 && (
                      <View style={[styles.stepLine, done && styles.stepLineDone]} />
                    )}
                  </View>
                  <View style={styles.stepBody}>
                    <Text style={[styles.stepLabel, (done || active) && { color: colors.text }]}>
                      {FRANCHISE_STATUS_LABEL[step]}
                    </Text>
                    {active && !isPaymentNode && (
                      <Text style={styles.stepHint}>In progress with FEDTODAB / LGU</Text>
                    )}
                    {/* B2: payment is recorded by the office; the driver only sees the status */}
                    {active && isPaymentNode && (
                      <View style={styles.payNowRow}>
                        {pendingReview ? (
                          <View style={styles.payNowPendingChip}>
                            <MaterialCommunityIcons name="clock-check-outline" size={14} color={colors.warning} />
                            <Text style={styles.payNowPendingText}>Proof under review</Text>
                          </View>
                        ) : (
                          <Text style={styles.stepHint}>
                            {billingState === 'to_bill'
                              ? 'Waiting for the billing statement from the office.'
                              : billingState === 'overdue'
                              ? 'Overdue — pay at the FEDTODAB office.'
                              : 'Pay at the FEDTODAB office; the office records it.'}
                          </Text>
                        )}
                      </View>
                    )}
                  </View>
                </View>
              );
            })}
          </View>

          <Text style={styles.sectionTitle}>Document Review</Text>
          <Card variant="outlined" padding="none" style={styles.docReviewCard}>
            {myApplication!.documents.map((doc, idx) => {
              const status = docReviewStatus(doc);
              const color =
                status === 'approved' ? colors.success : status === 'rejected' ? colors.error : colors.warning;
              return (
                <View
                  key={doc.name}
                  style={[styles.docReviewRow, idx === myApplication!.documents.length - 1 && { borderBottomWidth: 0 }]}
                >
                  <MaterialCommunityIcons
                    name={status === 'approved' ? 'check-circle' : status === 'rejected' ? 'close-circle' : 'clock-outline'}
                    size={18}
                    color={color}
                  />
                  <View style={{ flex: 1 }}>
                    <Text style={styles.docReviewName}>{doc.name}</Text>
                    {status === 'rejected' && doc.review_remarks ? (
                      <Text style={styles.docReviewRemark}>{doc.review_remarks}</Text>
                    ) : null}
                    {status === 'rejected' && canReupload ? (
                      <TouchableOpacity
                        onPress={() => reuploadDoc(doc.name)}
                        disabled={!!reuploading}
                        style={styles.reuploadBtn}
                        activeOpacity={0.8}
                      >
                        <MaterialCommunityIcons name="upload" size={14} color="#fff" />
                        <Text style={styles.reuploadText}>
                          {reuploading === doc.name ? 'Uploading...' : 'Re-upload'}
                        </Text>
                      </TouchableOpacity>
                    ) : null}
                  </View>
                  <Text style={[styles.docReviewStatus, { color }]}>{DOCUMENT_REVIEW_LABEL[status]}</Text>
                </View>
              );
            })}
          </Card>

          {anyDocumentRejected(myApplication!.documents) ? (
            <Card variant="outlined" padding="md" style={[styles.remarkCard, { borderColor: colors.error }]}>
              <MaterialCommunityIcons name="alert-circle-outline" size={18} color={colors.error} />
              <Text style={styles.remarkText}>
                Some documents were rejected. Tap "Re-upload" on each one to send a clear, valid copy.
              </Text>
            </Card>
          ) : null}

          {myApplication!.remarks ? (
            <Card variant="outlined" padding="md" style={styles.remarkCard}>
              <MaterialCommunityIcons name="information-outline" size={18} color={colors.info} />
              <Text style={styles.remarkText}>{myApplication!.remarks}</Text>
            </Card>
          ) : null}

          {/* Payment summary card — only shows once the status is 'payment' */}
          {isPaymentStep ? (
            <View style={styles.paymentSummaryCard}>
              <View style={styles.paymentSummaryHead}>
                <View style={styles.paymentSummaryIcon}>
                  <MaterialCommunityIcons name="cash-multiple" size={22} color={colors.primary} />
                </View>
                <View style={{ flex: 1 }}>
                  <Text style={styles.paymentSummaryTitle}>Payment of Fees</Text>
                  <Text style={styles.paymentSummaryAmount}>
                    ₱{Number(myApplication!.fees).toFixed(2)} due
                  </Text>
                </View>
                <View
                  style={[
                    styles.pendingChip,
                    billingState === 'overdue' && { backgroundColor: colors.errorLight },
                    billingState === 'to_bill' && { backgroundColor: colors.surfaceAlt },
                  ]}
                >
                  <MaterialCommunityIcons
                    name={billingState === 'overdue' ? 'alert-circle-outline' : 'clock-outline'}
                    size={13}
                    color={billingState === 'overdue' ? colors.error : billingState === 'to_bill' ? colors.textMuted : colors.warning}
                  />
                  <Text
                    style={[
                      styles.pendingChipText,
                      billingState === 'overdue' && { color: colors.error },
                      billingState === 'to_bill' && { color: colors.textMuted },
                    ]}
                  >
                    {billingState === 'for_verification' ? 'Under Review' : billingState === 'to_bill' ? 'Not Billed Yet' : billingState === 'overdue' ? 'Overdue' : 'Unpaid'}
                  </Text>
                </View>
              </View>

              {/* ── Billing statement (read-only) ── */}
              {billingState !== 'to_bill' ? (
                <>
                  <View style={styles.billedMethodsDivider} />
                  <Text style={styles.billedMethodsLabel}>BILLING STATEMENT</Text>
                  {[
                    { label: 'Statement no.', value: myApplication!.billing_statement_no || '—' },
                    { label: 'Billed on', value: billedOn },
                    { label: 'Due by', value: formatLongDate(dueDate), alert: billingState === 'overdue' },
                  ].map((line) => (
                    <View key={line.label} style={styles.billedMethodRow}>
                      <Text style={[styles.billedMethodDetail, { flex: 1, marginTop: 0 }]}>{line.label}</Text>
                      <Text style={[styles.billedMethodName, line.alert && { color: colors.error }]}>{line.value}</Text>
                    </View>
                  ))}
                </>
              ) : null}

              {/* ── After proof submitted: show only the chosen method ── */}
              {myApplication!.payment_review_status === 'pending_review' && myApplication!.chosen_payment_method_snapshot ? (() => {
                const cm = myApplication!.chosen_payment_method_snapshot!;
                const mColor = METHOD_COLOR[cm.method_type] || colors.primary;
                return (
                  <>
                    <View style={styles.billedMethodsDivider} />
                    <Text style={styles.billedMethodsLabel}>PAID VIA</Text>
                    <View style={styles.billedMethodRow}>
                      <View style={[styles.billedMethodDot, { backgroundColor: mColor + '20' }]}>
                        <MaterialCommunityIcons name={METHOD_ICON[cm.method_type] as any} size={16} color={mColor} />
                      </View>
                      <View style={{ flex: 1 }}>
                        <Text style={styles.billedMethodName}>{cm.display_name}</Text>
                        {cm.method_type !== 'face_to_face' && cm.account_number ? (
                          <Text style={[styles.billedMethodDetail, { color: mColor }]}>
                            {cm.account_name} · {cm.account_number}
                          </Text>
                        ) : cm.address ? (
                          <Text style={styles.billedMethodDetail}>{cm.address}</Text>
                        ) : null}
                      </View>
                      <View style={[styles.methodTypeBadge, { backgroundColor: mColor + '15' }]}>
                        <Text style={[styles.methodTypeBadgeText, { color: mColor }]}>
                          {METHOD_LABEL[cm.method_type]}
                        </Text>
                      </View>
                    </View>
                  </>
                );
              })() : null}

              {/* ── Once billed: how to pay (methods the admin put on the billing, read-only) ── */}
              {billingState !== 'to_bill' && (!myApplication!.payment_review_status || myApplication!.payment_review_status === 'awaiting_submission' || myApplication!.payment_review_status === 'rejected') ? (
                loadingLiveMethods ? (
                  <>
                    <View style={styles.billedMethodsDivider} />
                    <View style={[styles.billedMethodRow, { justifyContent: 'center' }]}>
                      <ActivityIndicator size="small" color={colors.primary} />
                      <Text style={[styles.billedMethodDetail, { marginLeft: 8 }]}>Loading payment methods…</Text>
                    </View>
                  </>
                ) : billedMethods.length > 0 ? (
                  <>
                    <View style={styles.billedMethodsDivider} />
                    <Text style={styles.billedMethodsLabel}>HOW TO PAY</Text>
                    {billedMethods.map((method) => {
                      const mColor = METHOD_COLOR[method.method_type] || colors.primary;
                      return (
                        <View key={method.id} style={styles.billedMethodRow}>
                          <View style={[styles.billedMethodDot, { backgroundColor: mColor + '20' }]}>
                            <MaterialCommunityIcons name={METHOD_ICON[method.method_type] as any} size={16} color={mColor} />
                          </View>
                          <View style={{ flex: 1 }}>
                            <Text style={styles.billedMethodName}>{method.display_name}</Text>
                            {method.method_type !== 'face_to_face' && method.account_number ? (
                              <Text style={[styles.billedMethodDetail, { color: mColor }]}>
                                {method.account_name} · {method.account_number}
                              </Text>
                            ) : method.address ? (
                              <Text style={styles.billedMethodDetail}>{method.address}</Text>
                            ) : null}
                          </View>
                          <View style={[styles.methodTypeBadge, { backgroundColor: mColor + '15' }]}>
                            <Text style={[styles.methodTypeBadgeText, { color: mColor }]}>
                              {METHOD_LABEL[method.method_type]}
                            </Text>
                          </View>
                        </View>
                      );
                    })}
                  </>
                ) : null
              ) : null}

              {myApplication!.payment_review_status !== 'pending_review' ? (
                <View style={styles.pendingPaymentRow}>
                  <MaterialCommunityIcons name="information-outline" size={18} color={colors.info} />
                  <View style={{ flex: 1 }}>
                    <Text style={styles.pendingPaymentRef}>
                      {billingState === 'to_bill'
                        ? 'The office will send your billing statement with the amount and due date. You will get a notification.'
                        : billedMethods.some((m) => m.method_type === 'gcash' || m.method_type === 'bank')
                        ? `Pay using GCash/bank above, then tap the button below to submit your screenshot. Or pay at ${SUPPORT.office} in person; the office will record it.`
                        : `Pay at ${SUPPORT.office} and keep your official receipt. The office records your payment.`}
                    </Text>
                  </View>
                </View>
              ) : null}

              {/* GCash / online proof button — only when billing has an online method */}
              {billingState !== 'to_bill'
               && (!myApplication!.payment_review_status
                   || myApplication!.payment_review_status === 'awaiting_submission'
                   || myApplication!.payment_review_status === 'rejected')
               && billedMethods.some((m) => m.method_type === 'gcash' || m.method_type === 'bank') ? (
                <>
                  {myApplication!.payment_review_status === 'rejected' ? (
                    <View style={styles.proofRejectedBanner}>
                      <MaterialCommunityIcons name="close-circle-outline" size={16} color={colors.error} />
                      <Text style={styles.proofRejectedText}>
                        Proof rejected{myApplication!.payment_rejection_reason ? `: ${myApplication!.payment_rejection_reason}` : ''}. Submit a clearer screenshot.
                      </Text>
                    </View>
                  ) : null}
                  <TouchableOpacity
                    style={styles.payOnlineBtn}
                    onPress={() => {
                      const online = billedMethods.filter((m) => m.method_type === 'gcash' || m.method_type === 'bank');
                      setProofChosenMethod(online.length === 1 ? online[0] : null);
                      setProofReference('');
                      setProofImageUri(null);
                      setShowProofModal(true);
                    }}
                    activeOpacity={0.85}
                  >
                    <MaterialCommunityIcons name="cellphone-check" size={20} color="#fff" />
                    <Text style={styles.payOnlineBtnText}>
                      {myApplication!.payment_review_status === 'rejected' ? 'Re-submit Payment Screenshot' : 'Submit GCash / Online Payment Proof'}
                    </Text>
                  </TouchableOpacity>
                </>
              ) : null}

              {myApplication!.payment_review_status === 'pending_review' ? (
                <View style={styles.pendingPaymentRow}>
                  <MaterialCommunityIcons name="clock-check-outline" size={18} color={colors.warning} />
                  <View style={{ flex: 1 }}>
                    <Text style={styles.pendingPaymentTitle}>Proof submitted — awaiting admin verification</Text>
                    {myApplication!.payment_reference ? (
                      <Text style={styles.pendingPaymentRef}>Ref: {myApplication!.payment_reference}</Text>
                    ) : null}
                  </View>
                </View>
              ) : null}
            </View>
          ) : null}

          {user?.id ? <MtopPaymentRecords driverId={user.id} refreshKey={`${myApplication!.id}:${myApplication!.updated_at}`} /> : null}
        </ScrollView>

        {/* ── GCash / Online Proof Modal ── */}
        <Modal
          visible={showProofModal}
          transparent
          animationType="slide"
          onRequestClose={() => !submittingProof && setShowProofModal(false)}
        >
          <View style={proofModalStyles.overlay}>
            <View style={proofModalStyles.sheet}>
              {/* Header */}
              <View style={proofModalStyles.header}>
                <View style={proofModalStyles.headerLeft}>
                  <View style={proofModalStyles.headerIcon}>
                    <MaterialCommunityIcons name="cellphone-check" size={20} color={colors.primary} />
                  </View>
                  <View>
                    <Text style={proofModalStyles.title}>Submit Payment Proof</Text>
                    <Text style={proofModalStyles.subtitle}>GCash / Bank Transfer</Text>
                  </View>
                </View>
                <TouchableOpacity
                  onPress={() => setShowProofModal(false)}
                  style={proofModalStyles.closeBtn}
                  disabled={submittingProof}
                  hitSlop={{ top: 12, bottom: 12, left: 12, right: 12 }}
                >
                  <MaterialCommunityIcons name="close" size={20} color={colors.text} />
                </TouchableOpacity>
              </View>

              <ScrollView
                contentContainerStyle={proofModalStyles.body}
                showsVerticalScrollIndicator={false}
                keyboardShouldPersistTaps="handled"
              >
                <Text style={proofModalStyles.hint}>
                  Pay using GCash or bank transfer first, then fill in your reference number and attach a screenshot of the confirmation.
                </Text>

                {/* Method selector — only shows when multiple online methods exist */}
                {(() => {
                  const online = billedMethods.filter((m) => m.method_type === 'gcash' || m.method_type === 'bank');
                  if (online.length <= 1) return null;
                  return (
                    <>
                      <Text style={proofModalStyles.fieldLabel}>PAYMENT METHOD USED</Text>
                      <View style={proofModalStyles.methodRow}>
                        {online.map((m) => {
                          const mColor = METHOD_COLOR[m.method_type] || colors.primary;
                          const active = proofChosenMethod?.id === m.id;
                          return (
                            <TouchableOpacity
                              key={m.id}
                              style={[proofModalStyles.methodOption, active && { borderColor: mColor, backgroundColor: mColor + '12' }]}
                              onPress={() => setProofChosenMethod(m)}
                              activeOpacity={0.8}
                            >
                              <MaterialCommunityIcons
                                name={METHOD_ICON[m.method_type] as any}
                                size={18}
                                color={active ? mColor : colors.textSecondary}
                              />
                              <Text style={[proofModalStyles.methodOptionText, active && { color: mColor, fontWeight: '700' }]}>
                                {m.display_name}
                              </Text>
                              {active ? (
                                <MaterialCommunityIcons name="check-circle" size={16} color={mColor} />
                              ) : null}
                            </TouchableOpacity>
                          );
                        })}
                      </View>
                    </>
                  );
                })()}

                <Text style={proofModalStyles.fieldLabel}>REFERENCE / TRANSACTION NUMBER</Text>
                <TextInput
                  style={proofModalStyles.input}
                  value={proofReference}
                  onChangeText={setProofReference}
                  onBlur={() => setProofReference((v) => v.trim().toUpperCase())}
                  placeholder="e.g. 1234567890"
                  placeholderTextColor={colors.textMuted}
                  autoCapitalize="characters"
                  autoCorrect={false}
                  maxLength={64}
                  editable={!submittingProof}
                />

                <Text style={proofModalStyles.fieldLabel}>PAYMENT SCREENSHOT</Text>
                <TouchableOpacity
                  style={[proofModalStyles.imagePicker, !!proofImageUri && proofModalStyles.imagePickerFilled]}
                  onPress={async () => {
                    try {
                      const img = await pickImageDataUri();
                      if (img) setProofImageUri(img);
                    } catch (err: any) {
                      void notify('Could not attach photo', err?.message || 'Please try again.');
                    }
                  }}
                  activeOpacity={0.8}
                  disabled={submittingProof}
                >
                  {proofImageUri ? (
                    <Image source={{ uri: proofImageUri }} style={proofModalStyles.imagePreview} resizeMode="cover" />
                  ) : (
                    <View style={proofModalStyles.imagePlaceholder}>
                      <MaterialCommunityIcons name="image-plus" size={32} color={colors.primary} />
                      <Text style={proofModalStyles.imagePlaceholderTitle}>Tap to attach screenshot</Text>
                      <Text style={proofModalStyles.imagePlaceholderHint}>JPEG or PNG, under 2.5 MB</Text>
                    </View>
                  )}
                </TouchableOpacity>
                {proofImageUri ? (
                  <TouchableOpacity
                    onPress={() => setProofImageUri(null)}
                    style={proofModalStyles.removeImageBtn}
                    disabled={submittingProof}
                  >
                    <MaterialCommunityIcons name="close-circle" size={14} color={colors.error} />
                    <Text style={proofModalStyles.removeImageText}>Remove photo</Text>
                  </TouchableOpacity>
                ) : null}

                <Button
                  variant="primary"
                  onPress={handleSubmitProof}
                  loading={submittingProof}
                  disabled={
                    !proofChosenMethod
                    || proofReference.trim().length < 3
                    || !proofImageUri
                    || submittingProof
                  }
                  style={proofModalStyles.submitBtn}
                >
                  Submit for Verification
                </Button>
              </ScrollView>
            </View>
          </View>
        </Modal>

      </View>
    );
  }

  // --- New application, re-application, or renewal requirements form ---
  const formType: FranchiseType = renewalMode || myApplication?.type === 'renewal' ? 'renewal' : 'new';
  const formFee = 1500;
  return (
    <View style={styles.container}>
      <Header subtitle={formType === 'renewal' ? 'Submit updated requirements for renewal' : 'Apply for a tricycle franchise'} />
      <ScrollView contentContainerStyle={styles.content} showsVerticalScrollIndicator={false}>
        {formType === 'renewal' ? (
          <Card variant="outlined" padding="md" style={styles.remarkCard}>
            <MaterialCommunityIcons name="autorenew" size={20} color={colors.primary} />
            <Text style={styles.remarkText}>
              Upload a current copy of every requirement below. Previous files are not reused, and the administrator will receive this as a Renewal request.
            </Text>
          </Card>
        ) : null}
        {myApplication?.status === 'rejected' && (
          <Card variant="outlined" padding="md" style={[styles.remarkCard, { borderColor: colors.error, flexDirection: 'column', gap: 12 }]}>
            <View style={{ flexDirection: 'row', alignItems: 'flex-start', gap: 12 }}>
              <MaterialCommunityIcons name="close-circle-outline" size={20} color={colors.error} />
              <View style={{ flex: 1 }}>
                <Text style={[styles.remarkText, { fontWeight: '700', color: colors.error, marginBottom: 4 }]}>
                  Application Rejected
                </Text>
                <Text style={styles.remarkText}>
                  {myApplication.remarks || 'Your previous application was rejected by the administrator.'}
                </Text>
              </View>
            </View>
            <View style={[styles.reapplyNote, { backgroundColor: colors.warningLight, borderRadius: radius.sm, padding: spacing.sm }]}>
              <MaterialCommunityIcons name="refresh" size={15} color={colors.warning} />
              <Text style={{ ...typography.bodySmall, color: colors.textSecondary, flex: 1 }}>
                Review the reason above, update your documents if needed, and re-submit below.
              </Text>
            </View>
          </Card>
        )}

        <Text style={styles.sectionTitle}>Unit Details</Text>
        <Card variant="elevated" padding="md">
          <Text style={styles.unitInputLabel}>DRIVER'S LICENSE NUMBER</Text>
          <View style={styles.readOnlyUnitField}>
            <MaterialCommunityIcons name="card-account-details-outline" size={17} color={colors.textMuted} />
            <Text style={[styles.readOnlyUnitValue, !accountLicenseNumber && { color: colors.error }]}>
              {accountLicenseNumber || 'No license number in driver account'}
            </Text>
          </View>
          <Text style={styles.accountPlateHint}>Automatically taken from your driver signup information. Upload the Driver's License image below for verification.</Text>
          <Text style={styles.unitInputLabel}>PLATE NUMBER</Text>
          <View style={styles.readOnlyUnitField}>
            <MaterialCommunityIcons name="lock-outline" size={17} color={colors.textMuted} />
            <Text style={[styles.readOnlyUnitValue, !accountPlate && { color: colors.error }]}>
              {accountPlate || 'No plate number in driver account'}
            </Text>
          </View>
          <Text style={styles.accountPlateHint}>Automatically taken from your driver account vehicle details.</Text>
          <Text style={styles.unitInputLabel}>TRICYCLE BODY NUMBER</Text>
          {formType === 'renewal' && (bodyNumber || myApplication?.body_number) ? (
            <>
              <View style={styles.readOnlyUnitField}>
                <MaterialCommunityIcons name="lock-outline" size={17} color={colors.textMuted} />
                <Text style={styles.readOnlyUnitValue}>{bodyNumber || myApplication?.body_number}</Text>
              </View>
              <Text style={styles.accountPlateHint}>Same body number as your current franchise — it does not change on renewal.</Text>
            </>
          ) : (
            <>
              <View style={styles.readOnlyUnitField}>
                <MaterialCommunityIcons name="account-tie-outline" size={17} color={colors.textMuted} />
                <Text style={[styles.readOnlyUnitValue, { color: colors.textMuted }]}>To be assigned by the administrator</Text>
              </View>
              <Text style={styles.accountPlateHint}>The FEDTODAB office assigns your body number when your MTOP is issued, after payment is verified.</Text>
            </>
          )}
        </Card>

        <Text style={styles.sectionTitle}>Select TODA (Required)</Text>
        <TouchableOpacity
          style={styles.todaSelect}
          onPress={() => setShowTodaPicker(true)}
          disabled={loadingTodas || registeredTodas.length === 0}
          activeOpacity={0.75}
        >
          <MaterialCommunityIcons name="account-group-outline" size={20} color={colors.primary} />
          <View style={{ flex: 1 }}>
            <Text style={styles.unitInputLabel}>TODA FOR THIS MTOP</Text>
            <Text style={[styles.todaSelectValue, !selectedToda && { color: colors.textMuted }]}>
              {loadingTodas
                ? 'Loading registered TODAs...'
                : selectedToda || (registeredTodas.length ? 'Tap to select a registered TODA' : 'No TODA registered in the app')}
            </Text>
          </View>
          <MaterialCommunityIcons name="chevron-down" size={22} color={colors.textMuted} />
        </TouchableOpacity>
        <Text style={styles.todaHint}>Select the TODA shown on your TODA Membership Certificate.</Text>

        <Modal visible={showTodaPicker} transparent animationType="slide" onRequestClose={() => setShowTodaPicker(false)}>
          <View style={styles.todaModalOverlay}>
            <View style={styles.todaModalSheet}>
              <View style={styles.todaModalHeader}>
                <Text style={styles.todaModalTitle}>Select Registered TODA</Text>
                <TouchableOpacity onPress={() => setShowTodaPicker(false)}>
                  <MaterialCommunityIcons name="close" size={23} color={colors.text} />
                </TouchableOpacity>
              </View>
              <ScrollView showsVerticalScrollIndicator={false}>
                {registeredTodas.map((toda) => (
                  <TouchableOpacity
                    key={toda.id}
                    style={[styles.todaOption, selectedToda === toda.name && styles.todaOptionSelected]}
                    onPress={() => {
                      setSelectedToda(toda.name);
                      setShowTodaPicker(false);
                    }}
                  >
                    <View style={{ flex: 1 }}>
                      <Text style={styles.todaOptionName}>{toda.name}</Text>
                      <Text style={styles.todaOptionArea}>
                        {[toda.area, toda.is_active ? 'Active' : 'Inactive'].filter(Boolean).join(' • ')}
                      </Text>
                    </View>
                    {selectedToda === toda.name ? <MaterialCommunityIcons name="check-circle" size={21} color={colors.primary} /> : null}
                  </TouchableOpacity>
                ))}
              </ScrollView>
            </View>
          </View>
        </Modal>

        <Text style={styles.sectionTitle}>Required Documents</Text>
        <Card variant="outlined" padding="none" style={styles.docCard}>
          {docs.map((doc, idx) => (
            <TouchableOpacity key={doc.name} style={[styles.docRow, idx === docs.length - 1 && { borderBottomWidth: 0 }]} onPress={() => pickDoc(idx)} activeOpacity={0.7}>
              {doc.uploaded && doc.file_url?.startsWith('data:image') ? (
                <Image source={{ uri: doc.file_url }} style={styles.docThumb} resizeMode="cover" />
              ) : (
                <View style={[styles.docIcon, doc.uploaded && { backgroundColor: colors.successLight }]}>
                  <MaterialCommunityIcons
                    name={doc.uploaded ? 'file-check' : 'plus'}
                    size={18}
                    color={doc.uploaded ? colors.success : colors.textMuted}
                  />
                </View>
              )}
              <View style={{ flex: 1 }}>
                <Text style={[styles.docName, doc.uploaded && { color: colors.text }]}>{doc.name}</Text>
                {doc.uploaded && (doc as any).file_name ? (
                  <Text style={styles.docFileName} numberOfLines={1}>{(doc as any).file_name}</Text>
                ) : null}
              </View>
              <Text style={[styles.docAction, doc.uploaded && { color: colors.success }]}>
                {doc.uploaded ? 'Replace' : 'Add'}
              </Text>
            </TouchableOpacity>
          ))}
        </Card>

        <View style={styles.feeRow}>
          <Text style={styles.feeLabel}>Filing & Franchise Fees</Text>
          <Text style={[styles.feeValue, typography.currency]}>₱{formFee.toLocaleString()}.00</Text>
        </View>

        <Button
          variant="primary"
          onPress={() => handleSubmit(formType)}
          disabled={!allUploaded || !accountLicenseNumber || !accountPlate || !selectedToda || submitting}
          loading={submitting}
        >
          {formType === 'renewal'
            ? 'Submit Renewal Request'
            : myApplication?.status === 'rejected'
            ? 'Re-submit Application'
            : 'Submit Application'}
        </Button>
        {renewalMode ? (
          <Button variant="outline" onPress={() => setRenewalMode(false)} disabled={submitting}>
            Cancel Renewal
          </Button>
        ) : null}
      </ScrollView>
    </View>
  );
};

const styles = StyleSheet.create({
  reuploadBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    alignSelf: 'flex-start',
    gap: 4,
    marginTop: 6,
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: radius.sm,
    backgroundColor: colors.primary,
  },
  reuploadText: {
    ...typography.labelSmall,
    color: '#fff',
    fontWeight: '700',
  },
  container: { 
    flex: 1, 
    backgroundColor: colors.surface 
  },
  header: {
    paddingTop: spacing.lg,
    paddingBottom: spacing.lg,
    paddingHorizontal: spacing.screen,
  },
  headerTitle: { 
    ...typography.h1,
    fontSize: 28,
  },
  headerSubtitle: { 
    ...typography.body,
    color: colors.textSecondary,
    marginTop: 2,
  },
  content: {
    paddingHorizontal: spacing.screen,
    paddingBottom: layout.contentBottom
  },
  mtopCard: { 
    backgroundColor: colors.primary,
    borderRadius: radius.xl, 
    overflow: 'hidden',
    ...shadows.lg,
    marginBottom: spacing.xl,
  },
  mtopHeader: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    padding: spacing.lg,
    backgroundColor: 'rgba(255,255,255,0.05)',
  },
  mtopBrand: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
  },
  mtopLogo: {
    width: 32,
    height: 32,
    borderRadius: 8,
    backgroundColor: 'rgba(255,255,255,0.2)',
    justifyContent: 'center',
    alignItems: 'center',
  },
  mtopBrandText: {
    ...typography.label,
    color: '#fff',
    fontSize: 11,
    letterSpacing: 1,
  },
  activeBadge: { 
    backgroundColor: colors.secondary, 
    paddingHorizontal: 10, 
    paddingVertical: 4, 
    borderRadius: radius.pill 
  },
  activeBadgeText: { 
    color: '#fff', 
    fontSize: 10, 
    fontWeight: '800', 
    letterSpacing: 1 
  },
  mtopBody: {
    padding: spacing.lg,
  },
  mtopLabel: { 
    ...typography.labelSmall,
    color: 'rgba(255,255,255,0.5)', 
    fontSize: 9,
    letterSpacing: 1.5,
  },
  mtopNumber: { 
    ...typography.h1,
    color: '#fff', 
    fontSize: 32, 
    marginTop: 4, 
    marginBottom: spacing.xl,
  },
  mtopGrid: { 
    flexDirection: 'row', 
    gap: spacing.xl,
    marginBottom: spacing.lg,
  },
  mtopItem: {
    flex: 1,
  },
  mtopValue: { 
    ...typography.subtitle,
    color: '#fff', 
    fontSize: 15,
    marginTop: 2,
  },
  mtopDivider: {
    height: 1,
    backgroundColor: 'rgba(255,255,255,0.1)',
    marginVertical: spacing.md,
  },
  mtopFooter: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
  },
  renewalBanner: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 10,
    padding: spacing.md,
    borderRadius: radius.lg,
    marginTop: spacing.md,
  },
  renewalBannerTitle: { ...typography.label, fontSize: 14 },
  renewalBannerText: { ...typography.bodySmall, color: colors.textSecondary, marginTop: 2, lineHeight: 18 },
  renewBtn: {
    height: 52,
    marginTop: spacing.md,
    marginBottom: spacing.lg,
  },
  couBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: spacing.sm,
    height: 52,
    marginBottom: spacing.lg,
    borderRadius: radius.md,
    borderWidth: 1.5,
    borderColor: colors.accent,
    backgroundColor: 'transparent',
  },
  couBtnText: {
    ...typography.label,
    color: colors.accent,
    fontSize: 14,
  },
  couChipRow: {
    marginBottom: spacing.md,
  },
  couChip: {
    flexDirection: 'row',
    alignItems: 'center',
    alignSelf: 'flex-start',
    borderRadius: radius.pill,
    paddingHorizontal: spacing.md,
    paddingVertical: 6,
    marginBottom: 4,
  },
  couChipText: {
    ...typography.labelSmall,
    fontWeight: '600',
  },
  couRejectReason: {
    ...typography.bodySmall,
    color: colors.error,
    marginTop: 2,
    paddingHorizontal: 4,
  },
  successionDocList: {
    marginTop: spacing.xs,
    gap: spacing.sm,
    paddingHorizontal: 4,
  },
  successionDocRow: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: spacing.sm,
  },
  successionDocName: {
    ...typography.bodySmall,
    color: colors.text,
  },
  successionDocStatus: {
    ...typography.labelSmall,
    marginTop: 1,
  },
  successionReupload: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    alignSelf: 'flex-start',
    minHeight: 36,
  },
  successionReuploadText: {
    ...typography.labelSmall,
    color: colors.accent,
    fontWeight: '700',
  },
  note: { 
    ...typography.bodySmall,
    color: colors.textMuted, 
    textAlign: 'center',
    lineHeight: 18,
  },
  statusCard: { 
    alignItems: 'center',
    marginBottom: spacing.xl,
  },
  statusBig: { 
    ...typography.h2,
    color: colors.primary 
  },
  statusSub: { 
    ...typography.bodySmall,
    color: colors.textSecondary, 
    marginTop: 4 
  },
  stepper: { 
    backgroundColor: colors.surfaceAlt, 
    borderRadius: radius.lg, 
    padding: spacing.lg, 
    marginBottom: spacing.xl,
  },
  step: { flexDirection: 'row' },
  stepIndicatorCol: { alignItems: 'center', marginRight: spacing.md },
  stepDot: {
    width: 26,
    height: 26,
    borderRadius: 13,
    backgroundColor: colors.border,
    justifyContent: 'center',
    alignItems: 'center',
  },
  stepDotDone: { backgroundColor: colors.secondary },
  stepDotActive: { backgroundColor: colors.primary },
  stepNum: { 
    ...typography.labelSmall,
    color: colors.textMuted 
  },
  stepLine: { 
    width: 2, 
    flex: 1, 
    minHeight: 24, 
    backgroundColor: colors.border, 
    marginVertical: 4 
  },
  stepLineDone: { backgroundColor: colors.secondary },
  stepBody: { flex: 1, paddingBottom: spacing.lg },
  stepLabel: { 
    ...typography.label,
    color: colors.textMuted,
  },
  stepHint: { 
    ...typography.bodySmall,
    color: colors.textSecondary, 
    marginTop: 2 
  },
  docReviewCard: {
    overflow: 'hidden',
    marginBottom: spacing.xl,
  },
  docReviewRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.md,
    padding: spacing.md,
    borderBottomWidth: 1,
    borderBottomColor: colors.borderLight,
  },
  docReviewName: {
    ...typography.label,
    fontSize: 13,
    color: colors.text,
  },
  docReviewRemark: {
    ...typography.bodySmall,
    fontSize: 11,
    color: colors.error,
    marginTop: 2,
  },
  docReviewStatus: {
    ...typography.labelSmall,
    fontSize: 10,
    fontWeight: '800',
    textTransform: 'uppercase',
    letterSpacing: 0.3,
  },
  remarkCard: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    marginBottom: spacing.xl,
  },
  remarkText: { 
    flex: 1, 
    ...typography.bodySmall,
    color: colors.textSecondary, 
  },
  reapplyNote: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 8,
  },
  sectionTitle: { 
    ...typography.label,
    color: colors.textMuted, 
    fontSize: 11,
    letterSpacing: 1.5,
    marginBottom: spacing.md, 
    marginTop: spacing.md 
  },
  infoCard: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.md,
    marginBottom: spacing.lg,
  },
  infoLabel: {
    ...typography.labelSmall,
    color: colors.textMuted,
    fontSize: 9,
    letterSpacing: 1,
  },
  infoValue: { 
    ...typography.subtitle,
    fontSize: 16,
    color: colors.text 
  },
  unitInputLabel: {
    ...typography.labelSmall,
    color: colors.textMuted,
    letterSpacing: 0.8,
    marginBottom: 6,
  },
  unitInput: {
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: radius.md,
    paddingHorizontal: spacing.md,
    paddingVertical: 12,
    ...typography.body,
    color: colors.text,
    backgroundColor: colors.surfaceAlt,
    marginBottom: spacing.md,
  },
  readOnlyUnitField: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: radius.md,
    paddingHorizontal: spacing.md,
    paddingVertical: 12,
    backgroundColor: colors.surfaceAlt,
  },
  readOnlyUnitValue: {
    ...typography.body,
    color: colors.text,
    flex: 1,
  },
  accountPlateHint: {
    ...typography.bodySmall,
    color: colors.textMuted,
    marginTop: 5,
    marginBottom: spacing.md,
  },
  unitInputHint: {
    ...typography.bodySmall,
    color: colors.textSecondary,
    lineHeight: 18,
  },
  todaSelect: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.md,
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: radius.md,
    backgroundColor: colors.surfaceAlt,
    padding: spacing.md,
  },
  todaSelectValue: {
    ...typography.body,
    color: colors.text,
    marginTop: 3,
  },
  todaHint: {
    ...typography.bodySmall,
    color: colors.textMuted,
    marginTop: spacing.xs,
    marginBottom: spacing.md,
  },
  todaModalOverlay: {
    flex: 1,
    justifyContent: 'flex-end',
    backgroundColor: 'rgba(0,0,0,0.45)',
  },
  todaModalSheet: {
    maxHeight: '70%',
    backgroundColor: colors.surface,
    borderTopLeftRadius: radius.xl,
    borderTopRightRadius: radius.xl,
    paddingBottom: spacing.xl,
  },
  todaModalHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    padding: spacing.lg,
    borderBottomWidth: 1,
    borderBottomColor: colors.borderLight,
  },
  todaModalTitle: {
    ...typography.subtitle,
    color: colors.text,
    fontWeight: '700',
  },
  todaOption: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.md,
    borderBottomWidth: 1,
    borderBottomColor: colors.borderLight,
  },
  todaOptionSelected: {
    backgroundColor: colors.primaryLight,
  },
  todaOptionName: {
    ...typography.label,
    color: colors.text,
  },
  todaOptionArea: {
    ...typography.bodySmall,
    color: colors.textSecondary,
    marginTop: 2,
  },
  docCard: { 
    overflow: 'hidden',
    marginBottom: spacing.lg,
  },
  docRow: { 
    flexDirection: 'row', 
    alignItems: 'center', 
    padding: spacing.md, 
    gap: spacing.md,
    borderBottomWidth: 1,
    borderBottomColor: colors.borderLight,
  },
  docIcon: {
    width: 36,
    height: 36,
    borderRadius: radius.md,
    backgroundColor: colors.surfaceAlt,
    justifyContent: 'center',
    alignItems: 'center',
  },
  docName: {
    ...typography.label,
    color: colors.textSecondary
  },
  docFileName: {
    ...typography.bodySmall,
    color: colors.textMuted,
    fontSize: 11,
    marginTop: 1,
  },
  docThumb: {
    width: 36,
    height: 36,
    borderRadius: radius.md,
    backgroundColor: colors.surfaceAlt,
  },
  docAction: { 
    ...typography.labelSmall,
    color: colors.accent,
    fontWeight: '700',
  },
  feeRow: { 
    flexDirection: 'row', 
    justifyContent: 'space-between', 
    alignItems: 'center', 
    marginBottom: spacing.xl,
  },
  feeLabel: { 
    ...typography.body,
    color: colors.textSecondary,
  },
  feeValue: { 
    ...typography.h2,
    color: colors.text 
  },
  // ── Stepper: payment status row ──
  payNowRow: {
    marginTop: 4,
  },
  payNowPendingChip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    marginTop: spacing.sm,
    alignSelf: 'flex-start',
    paddingHorizontal: spacing.sm,
    paddingVertical: 5,
    borderRadius: radius.sm,
    backgroundColor: colors.warningLight,
  },
  payNowPendingText: {
    ...typography.labelSmall,
    color: colors.warning,
    fontSize: 11,
    fontWeight: '700',
  },
  // ── Payment summary card ──
  paymentSummaryCard: {
    marginTop: spacing.md,
    marginBottom: spacing.xl,
    backgroundColor: colors.surface,
    borderRadius: radius.lg,
    borderWidth: 1.5,
    borderColor: colors.primary + '40',
    overflow: 'hidden',
  },
  paymentSummaryHead: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.md,
    padding: spacing.md,
    backgroundColor: colors.primaryLight,
  },
  paymentSummaryIcon: {
    width: 44,
    height: 44,
    borderRadius: radius.md,
    backgroundColor: colors.primary + '20',
    alignItems: 'center',
    justifyContent: 'center',
  },
  paymentSummaryTitle: {
    ...typography.label,
    color: colors.text,
    fontSize: 15,
  },
  paymentSummaryAmount: {
    ...typography.h3,
    color: colors.primary,
    fontSize: 17,
    marginTop: 2,
  },
  pendingChip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    paddingHorizontal: spacing.sm,
    paddingVertical: 6,
    borderRadius: radius.sm,
    backgroundColor: colors.warningLight,
    flexShrink: 0,
  },
  pendingChipText: {
    ...typography.labelSmall,
    color: colors.warning,
    fontSize: 10,
    fontWeight: '800',
  },
  billedMethodsDivider: {
    height: 1,
    backgroundColor: colors.borderLight,
    marginHorizontal: spacing.md,
  },
  billedMethodsLabel: {
    ...typography.labelSmall,
    color: colors.textMuted,
    fontSize: 9,
    letterSpacing: 1,
    marginHorizontal: spacing.md,
    marginTop: spacing.md,
    marginBottom: spacing.sm,
  },
  billedMethodRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.md,
    paddingHorizontal: spacing.md,
    paddingVertical: 10,
    borderTopWidth: 1,
    borderTopColor: colors.borderLight,
  },
  billedMethodDot: {
    width: 34,
    height: 34,
    borderRadius: radius.sm,
    alignItems: 'center',
    justifyContent: 'center',
    flexShrink: 0,
  },
  billedMethodName: {
    ...typography.label,
    color: colors.text,
    fontSize: 14,
  },
  billedMethodDetail: {
    ...typography.bodySmall,
    color: colors.textSecondary,
    marginTop: 1,
  },
  methodTypeBadge: {
    paddingHorizontal: 7,
    paddingVertical: 3,
    borderRadius: radius.pill,
    flexShrink: 0,
  },
  methodTypeBadgeText: {
    ...typography.labelSmall,
    fontSize: 9,
    fontWeight: '800',
    letterSpacing: 0.3,
  },
  pendingPaymentRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.md,
    margin: spacing.md,
    padding: spacing.md,
    borderRadius: radius.md,
    backgroundColor: colors.warningLight,
  },
  pendingPaymentTitle: {
    ...typography.label,
    color: colors.text,
    fontSize: 13,
  },
  pendingPaymentRef: {
    ...typography.bodySmall,
    color: colors.textSecondary,
    marginTop: 2,
  },
  // ── GCash / Online payment button ──
  payOnlineBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: spacing.sm,
    backgroundColor: '#0066FF',
    borderRadius: radius.md,
    marginTop: spacing.md,
    paddingVertical: 14,
    paddingHorizontal: spacing.lg,
  },
  payOnlineBtnText: {
    ...typography.button,
    color: '#fff',
    fontSize: 14,
  },
  proofRejectedBanner: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: spacing.sm,
    backgroundColor: colors.errorLight,
    borderRadius: radius.sm,
    padding: spacing.sm,
    marginTop: spacing.sm,
  },
  proofRejectedText: {
    ...typography.bodySmall,
    color: colors.error,
    flex: 1,
  },
});

// ─────────────────────────────────────────────────────────────────────────────
// Change of Unit modal styles
// ─────────────────────────────────────────────────────────────────────────────
const couModalStyles = StyleSheet.create({
  overlay: {
    flex: 1,
    backgroundColor: 'rgba(0,0,0,0.45)',
    justifyContent: 'flex-end',
  },
  sheet: {
    backgroundColor: colors.surface,
    borderTopLeftRadius: radius.xl,
    borderTopRightRadius: radius.xl,
    maxHeight: '85%',
    paddingBottom: spacing.xl,
  },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: spacing.lg,
    paddingTop: spacing.lg,
    paddingBottom: spacing.md,
    borderBottomWidth: 1,
    borderBottomColor: colors.borderLight,
  },
  title: {
    ...typography.subtitle,
    color: colors.text,
    fontWeight: '700',
    flex: 1,
  },
  closeBtn: {
    padding: 4,
  },
  body: {
    paddingHorizontal: spacing.lg,
    paddingTop: spacing.md,
    paddingBottom: spacing.lg,
  },
  hint: {
    ...typography.bodySmall,
    color: colors.textSecondary,
    marginBottom: spacing.lg,
    lineHeight: 18,
  },
  typeRow: {
    flexDirection: 'row',
    gap: spacing.sm,
    marginBottom: spacing.md,
  },
  typeOption: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: spacing.sm,
    borderWidth: 1,
    borderColor: colors.primary,
    borderRadius: radius.md,
    paddingVertical: 12,
  },
  typeOptionActive: {
    backgroundColor: colors.primary,
  },
  typeOptionText: {
    ...typography.label,
    color: colors.primary,
  },
  label: {
    ...typography.labelSmall,
    color: colors.textMuted,
    letterSpacing: 0.6,
    marginBottom: 6,
    marginTop: spacing.sm,
  },
  input: {
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: radius.md,
    paddingHorizontal: spacing.md,
    paddingVertical: 12,
    ...typography.body,
    color: colors.text,
    backgroundColor: colors.surfaceAlt,
    marginBottom: spacing.sm,
  },
  submitBtn: {
    marginTop: spacing.lg,
    height: 52,
  },
  labelOptional: {
    ...typography.bodySmall,
    color: colors.textMuted,
    fontWeight: '400',
    textTransform: 'none',
    letterSpacing: 0,
  },
  imagePicker: {
    borderWidth: 1.5,
    borderStyle: 'dashed',
    borderColor: colors.primary,
    borderRadius: radius.md,
    overflow: 'hidden',
    marginBottom: spacing.xs,
    backgroundColor: colors.primaryLight,
    minHeight: 110,
  },
  imagePickerPlaceholder: {
    alignItems: 'center',
    justifyContent: 'center',
    gap: spacing.xs,
    paddingVertical: spacing.lg,
  },
  imagePickerText: {
    ...typography.label,
    color: colors.primary,
    fontSize: 13,
  },
  imagePreview: {
    width: '100%',
    height: 140,
  },
  removeImageBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    alignSelf: 'flex-start',
    marginBottom: spacing.md,
  },
  removeImageText: {
    ...typography.labelSmall,
    color: colors.error,
    fontSize: 12,
    fontWeight: '700',
  },
});

// ─────────────────────────────────────────────────────────────────────────────
// GCash / Online proof modal — dedicated styles
// ─────────────────────────────────────────────────────────────────────────────
const proofModalStyles = StyleSheet.create({
  overlay: {
    flex: 1,
    backgroundColor: 'rgba(0,0,0,0.5)',
    justifyContent: 'flex-end',
  },
  sheet: {
    backgroundColor: colors.surface,
    borderTopLeftRadius: radius.xl,
    borderTopRightRadius: radius.xl,
    maxHeight: '90%',
    paddingBottom: spacing.xl,
  },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: spacing.lg,
    paddingTop: spacing.lg,
    paddingBottom: spacing.md,
    borderBottomWidth: 1,
    borderBottomColor: colors.borderLight,
  },
  headerLeft: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    flex: 1,
  },
  headerIcon: {
    width: 40,
    height: 40,
    borderRadius: radius.md,
    backgroundColor: colors.primaryLight,
    alignItems: 'center',
    justifyContent: 'center',
  },
  title: {
    ...typography.h3,
    fontSize: 16,
    color: colors.text,
  },
  subtitle: {
    ...typography.bodySmall,
    color: colors.textSecondary,
    marginTop: 1,
  },
  closeBtn: {
    width: 44,
    height: 44,
    borderRadius: radius.md,
    backgroundColor: colors.surfaceAlt,
    alignItems: 'center',
    justifyContent: 'center',
    marginLeft: spacing.sm,
    flexShrink: 0,
  },
  body: {
    paddingHorizontal: spacing.lg,
    paddingTop: spacing.lg,
    paddingBottom: spacing.lg,
  },
  hint: {
    ...typography.body,
    color: colors.textSecondary,
    marginBottom: spacing.lg,
    lineHeight: 20,
    fontSize: 14,
  },
  fieldLabel: {
    ...typography.labelSmall,
    color: colors.textMuted,
    letterSpacing: 0.8,
    marginBottom: 6,
    marginTop: spacing.md,
    fontSize: 10,
  },
  methodRow: {
    gap: spacing.sm,
    marginBottom: spacing.xs,
  },
  methodOption: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    borderWidth: 1.5,
    borderColor: colors.border,
    borderRadius: radius.md,
    paddingVertical: 12,
    paddingHorizontal: spacing.md,
    backgroundColor: colors.surfaceAlt,
  },
  methodOptionText: {
    ...typography.label,
    color: colors.textSecondary,
    flex: 1,
    fontSize: 14,
  },
  input: {
    borderWidth: 1.5,
    borderColor: colors.border,
    borderRadius: radius.md,
    paddingHorizontal: spacing.md,
    paddingVertical: 13,
    ...typography.body,
    color: colors.text,
    fontSize: 15,
    backgroundColor: colors.surfaceAlt,
    marginBottom: spacing.xs,
  },
  imagePicker: {
    borderWidth: 1.5,
    borderStyle: 'dashed',
    borderColor: colors.primary,
    borderRadius: radius.md,
    overflow: 'hidden',
    backgroundColor: colors.primaryLight,
    minHeight: 120,
    marginBottom: spacing.xs,
  },
  imagePickerFilled: {
    borderStyle: 'solid',
    borderColor: colors.primary,
  },
  imagePlaceholder: {
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
    paddingVertical: spacing.xl,
  },
  imagePlaceholderTitle: {
    ...typography.label,
    color: colors.primary,
    fontSize: 14,
  },
  imagePlaceholderHint: {
    ...typography.bodySmall,
    color: colors.textMuted,
    fontSize: 11,
  },
  imagePreview: {
    width: '100%',
    height: 160,
  },
  removeImageBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    alignSelf: 'flex-start',
    paddingVertical: 6,
    marginBottom: spacing.xs,
  },
  removeImageText: {
    ...typography.labelSmall,
    color: colors.error,
    fontSize: 12,
  },
  submitBtn: {
    marginTop: spacing.lg,
    height: 52,
  },
});
