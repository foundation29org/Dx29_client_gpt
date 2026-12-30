import { Component, Inject, OnInit, OnDestroy, PLATFORM_ID, ViewChild, ElementRef, ViewChildren, QueryList, Renderer2, TemplateRef, ChangeDetectionStrategy } from '@angular/core';
import { isPlatformBrowser } from '@angular/common';
import { ActivatedRoute, Router } from '@angular/router';
import { Subscription, firstValueFrom } from 'rxjs';
import { first, timeout } from 'rxjs/operators';
import { EventsService } from 'app/shared/services/events.service';
import Swal from 'sweetalert2';
import { TranslateService } from '@ngx-translate/core';
import { NgbModal, NgbModalRef, NgbModalOptions } from '@ng-bootstrap/ng-bootstrap';
import { HttpClient, HttpEvent, HttpEventType } from "@angular/common/http";
import { ApiDx29ServerService } from 'app/shared/services/api-dx29-server.service';
import { Clipboard } from "@angular/cdk/clipboard"
import { InsightsService } from 'app/shared/services/azureInsights.service';
import { AnalyticsService } from 'app/shared/services/analytics.service';
import { FeedbackPageComponent } from 'app/pages/land/feedback/feedback-page.component';
import { UuidService } from 'app/shared/services/uuid.service';
import { LangService } from 'app/shared/services/lang.service';
import { BrandingService } from 'app/shared/services/branding.service';
import { DonatePromptService } from 'app/shared/services/donate-prompt.service';
import { IframeParamsService, IframeParams } from 'app/shared/services/iframe-params.service';
import { MedicalInfoModalComponent } from '../medical-info-modal/medical-info-modal.component';
import { IntentEnrichmentService } from 'app/shared/services/intent-enrichment.service';
import { afterNextPaint } from 'app/shared/utils/after-next-paint';
import { CountryContextService } from 'app/shared/services/country-context.service';
import { environment } from 'environments/environment';
import { ProgressCreep } from 'app/shared/utils/progress-creep';
import { DIAGNOSTIC_GUIDANCE_QUESTIONS } from 'app/shared/models/diagnostic-guidance-question';
import {
    compressImagesForRetry,
    evaluateSlowImageUpload,
    hasCompressibleImages,
    isUploadConnectionFailure
} from 'app/shared/utils/upload-recovery';
import { stripRemoteMedia } from '../../../shared/utils/strip-remote-media';
declare let gtag: any;

// Imagen procesada por /medical/analyze. El servidor nunca devuelve URLs:
// la única referencia es el uploadId, común a todas las imágenes del análisis.
// Las imágenes documentales (routing ocr_text) no se guardan: su texto ya va
// en la descripción y llegan con uploadId/index a null.
interface MultimodalImageReference {
    uploadId: string | null;
    index: number | null;
    name: string;
    size?: number;
    mimeType?: string;
    // false para imágenes documentales ya convertidas a texto por V1.
    diagnosticUse?: boolean;
    routing?: 'vision' | 'ocr_text' | 'not_medical';
}

type MultimodalFileStatus = 'pending' | 'processing' | 'completed' | 'warning' | 'error';

// El intento de abrir el WebSocket ya no sirve: otra petición más reciente se
// ha quedado con la conexión, el usuario canceló o salió de la página. No es un
// fallo de red: no se reintenta ni se enseña como error.
class WebSocketConnectCancelled extends Error {
    constructor(readonly reason: 'superseded' | 'cancelled' | 'destroyed') {
        super('WebSocket connection cancelled: ' + reason);
    }
}

@Component({
    selector: 'app-undiagnosed-page',
    templateUrl: './undiagnosed-page.component.html',
    styleUrls: ['./undiagnosed-page.component.scss'],
    providers: [ApiDx29ServerService],
    changeDetection: ChangeDetectionStrategy.Eager,
    standalone: false
})

export class UndiagnosedPageComponent implements OnInit, OnDestroy {

    // Keep in sync with Server/controllers/all/multimodalInput.js
    readonly multimodalUploadLimits = Object.freeze({
        maxDocuments: 5,
        maxImages: 5,
        maxTotalBytes: 20 * 1024 * 1024,
        maxTotalMB: 20
    });

    private static readonly SUPPORTED_DOC_TYPES = [
        'application/pdf',
        'application/msword',
        'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        'text/plain'
    ];

    // Por encima de este peso total, la subida por red móvil puede tardar
    // decenas de segundos: se avisa de que no hay que cerrar la ventana.
    private static readonly SLOW_UPLOAD_WARNING_BYTES = 6 * 1024 * 1024;
    // Códigos que /medical/analyze pone en cada error de `details` cuando rechaza
    // un archivo. El servidor decide el motivo; el texto, por idioma, es nuestro.
    private static readonly FILE_REJECTION_MESSAGE_KEYS: Readonly<Record<string, string>> = {
        FILE_EMPTY: 'generics.fileEmpty',
        FILE_CONTENT_MISMATCH: 'generics.fileContentMismatch'
    };

    // Fracción del peso máximo a partir de la cual se muestra el contador de subida.
    private static readonly UPLOAD_COUNTER_THRESHOLD = 0.75;

    private static readonly SUPPORTED_IMAGE_TYPES = [
        'image/jpeg',
        'image/png',
        'image/webp'
    ];

    // El resto de fallbackReason del servidor acaban en visión, que es el
    // desenlace correcto para una imagen médica: no son avisos.
    private static readonly IMAGE_WARNING_REASONS = [
        'classification_failed',
        'ocr_failed'
    ];

    // Tope de descripción de /diagnose, /questions/followup y /disease/info.
    private static readonly MAX_DESCRIPTION_CHARS = 8000;

    private subscription: Subscription = new Subscription();
    medicalTextOriginal: string = '';
    editmedicalText: string = '';
    medicalTextEng: string = '';
    differentialTextOriginal: string = '';
    differentialTextTranslated: string = '';
    copyMedicalText: string = '';
    modalReference?: NgbModalRef;
    topRelatedConditions: any = [];
    // El servidor indica si se muestra el nombre original en inglés (hindi, árabe...)
    showEnglishName: boolean = false;
    diseaseListEn: any = [];
    diseaseListText: string = '';
    lang: string = 'en';
    detectedLang: string = 'en';
    selectedInfoDiseaseIndex: number = -1;
    _startTime: any;
    myuuid: string = '';
    currentStep: number = 1;
    questions: any = [];
    answerAI: string = '';
    showErrorCall1: boolean = false;
    showErrorCall2: boolean = false;
    callingAI: boolean = false;
    private forceDiagnosisNext = false;
    // Modo avanzado (Claude Opus 5.6): se ofrece tras un voto negativo o desde un botón,
    // una vez por caso. Antes se pregunta por qué no convencieron los resultados
    // (motivos cerrados, sin texto libre).
    readonly advancedReasons = ['missing_suspected', 'too_generic', 'not_matching', 'want_second_opinion', 'other'];
    private static readonly ADVANCED_MODEL = 'claudeopus56';
    private advancedUsedForCase = false;
    private pendingAdvanced: { reason: string; source: 'vote_down' | 'button' } | null = null;
    // Los resultados que se ven ahora vienen del modo avanzado
    resultsAreAdvanced = false;
    // Barra de progreso del diagnóstico: lo que se ve y el avance simulado mientras analiza
    private progressShown = 0;
    // Si el popup ya se cerró (resultado, error o cancelar), el avance se detiene solo
    private readonly progressCreep = new ProgressCreep(
        (value) => this.setProgressBar(Math.max(this.progressShown, value)),
        () => !!document.getElementById('progress-bar')
    );
    // Primera interacción por visita: permite localizar dónde se pierde el visitante antes de enviar.
    private focusEventSent = false;
    private firstTextEventSent = false;
    loadingAnswerAI: boolean = false;
    selectedDisease: string = '';
    options: any = {};
    optionSelected: any = {};
    sendingVote: boolean = false;
    selectorOption: string = '';
    symtpmsLabel: string = '';
    sending: boolean = false;
    symptomsDifferencial: any = [];
    selectedQuestion: string = '';
    email: string = '';
    loadMoreDiseases: boolean = false;
    showErrorForm: boolean = false;
    sponsors: any[] = [];

    hasAnonymize: boolean = false;
    // Se taparon datos personales en algún diagnóstico de este caso. hasAnonymize se
    // borra al volver a diagnosticar el texto ya enmascarado; esto solo con newPatient.
    caseTextMasked: boolean = false;
    callingAnonymize: boolean = false;
    tienePrisa: boolean = false;
    resultAnonymized: string = '';
    copyResultAnonymized: string = '';
    timezone: string = 'UTC';
    terms2: boolean = false;
    model: string = 'gpt56terra';
    
    // Texto de la región aria-live (WCAG 4.1.3)
    a11yStatusMessage: string = '';
    private a11yFocusTimeout: ReturnType<typeof setTimeout> | null = null;

    dictating: boolean = false;

    // Propiedad para manejar el placeholder
    textareaPlaceholder: string = '';
    private fullPlaceholderText: string = ''; // Almacena el texto completo del placeholder
    private typingInterval: any; // Para el intervalo de animación

    // Nuevas propiedades para la funcionalidad de preguntas de seguimiento
    showFollowUpQuestions: boolean = false;
    followUpQuestions: any[] = [];
    selectedFollowUpAnswer: string = '';
    followUpAnswers: any = {};
    loadingFollowUpQuestions: boolean = false;
    processingFollowUpAnswers: boolean = false;
    hypothesisFollowUpDisease: string = '';

    @ViewChildren('autoajustable') textAreas!: QueryList<ElementRef>;
    @ViewChild('autoajustable', { static: false }) mainTextArea!: ElementRef;
    @ViewChild('fileInput', { static: false }) mainFileInput!: ElementRef<HTMLInputElement>;
    @ViewChild('contentFollowUpQuestions', { static: false }) contentFollowUpQuestions!: TemplateRef<any>;
    @ViewChild('textareaedit') textareaEdit!: ElementRef;

    modeFunctionality: boolean = false;
    private clickCounter: number = 0;
    private lastClickTime: number = 0;
    currentYear: number = new Date().getFullYear();
    generatingPDF: boolean = false;

    selectedFiles: File[] = [];
    summary: string = '';
    details: any = null;
    inferredProfile: any = null;

    isDragOver = false;

    filesAnalyzed = false;
    failedDocumentNames: string[] = [];
    notMedicalImageNames: string[] = [];
    private fileProcessingStatuses = new Map<string, MultimodalFileStatus>();
    private multimodalRequestSubscription: Subscription | null = null;
    private multimodalPreprocessingCompleted = false;
    // /medical/analyze responde en cuanto acepta los ficheros; hasta que llega
    // el mensaje 'preprocessing' por el WebSocket el análisis sigue en curso.
    private awaitingMultimodalPreprocessing = false;
    private activeMultimodalRun = 0;
    lastMultimodalCorrelationId = '';
    
    // Referencia a las imágenes del último análisis. Se reenvía tal cual a
    // /diagnose y /disease/info; el servidor decide cuáles llegan al modelo.
    // Cualquier cambio en los ficheros la invalida: el siguiente análisis
    // parte de cero y crea un uploadId nuevo.
    currentUploadId: string | null = null;
    currentImages: MultimodalImageReference[] = [];

    // Propiedades para WebSocket/PubSub
    private webSocket: WebSocket | null = null;
    private isWebSocketConnected: boolean = false;
    // Primer intento con el margen de siempre; el reintento con más, porque
    // los que agotan el tiempo suelen ser redes móviles lentas.
    private static readonly WS_CONNECT_TIMEOUT_MS = 10000;
    private static readonly WS_RETRY_TIMEOUT_MS = 15000;
    private static readonly WS_RETRY_DELAY_MS = 1000;
    // Un reintento pendiente no debe abrir un socket con la página ya cerrada.
    private componentDestroyed = false;
    // Cada conexión que se pide se numera. Solo la última puede quedarse con
    // this.webSocket: si dos peticiones se solapan (un segundo clic mientras la
    // primera conecta), la anterior se retira sin cerrar el socket de la nueva.
    private wsConnectSeq = 0;
    // El diálogo pone «Conectando…» a los 100 ms. Si el servidor ya ha
    // mandado progreso, ese timeout no debe devolver la barra a 0.
    private serverProgressReceived = false;

    // Propiedades para parámetros de iframe
    iframeParams: IframeParams = {};
    isInIframe: boolean = false;

    shouldShowDonate: boolean = false;
    // Enlace a Colaboración al final de la portada: solo en los tenants que la llevan en el menú
    showCollaborationLink: boolean = false;
    shouldShowQuestionsPage: boolean = false;
    donateLink: string = '/donate?from=results';
    donateExportLink: string = '/donate?from=export';

    get selectedImagesCount(): number {
        return (this.selectedFiles || []).filter(f => f.type && UndiagnosedPageComponent.SUPPORTED_IMAGE_TYPES.includes(f.type)).length;
    }
    get selectedDocsCount(): number {
        return (this.selectedFiles || []).filter(f => f.type && UndiagnosedPageComponent.SUPPORTED_DOC_TYPES.includes(f.type)).length;
    }
    get selectedTotalMB(): number {
        const bytes = (this.selectedFiles || [])
            .reduce((acc: number, file: File) => acc + (file.size || 0), 0);
        return Math.round((bytes / (1024 * 1024)) * 10) / 10;
    }
    // Los límites ya se aplican al añadir archivos (validateAndAddFiles): el
    // contador solo aporta cuando falta poco para llegar a ellos.
    get nearUploadLimit(): boolean {
        const limits = this.multimodalUploadLimits;
        return this.selectedDocsCount >= limits.maxDocuments - 1
            || this.selectedImagesCount >= limits.maxImages - 1
            || this.selectedTotalMB >= limits.maxTotalMB * UndiagnosedPageComponent.UPLOAD_COUNTER_THRESHOLD;
    }
    // currentImages también lista las imágenes convertidas a texto
    // (diagnosticUse: false); esas no llegan al modelo. El servidor solo crea
    // uploadId si al menos una imagen va a visión.
    get hasDiagnosticImages(): boolean {
        return !!this.currentUploadId;
    }

    private clearUploadReference(): void {
        this.discardUploadOnServer(this.currentUploadId);
        this.currentUploadId = null;
        this.currentImages = [];
    }

    // Borrado activo de las imágenes en cuanto dejan de referenciarse (nuevo
    // paciente, cambio de ficheros, nuevo análisis). Best effort: si la llamada
    // falla o el usuario cierra la pestaña, blobCleanup las borra a las 24 h.
    // No se añade a `this.subscription` para que destruir el componente no
    // cancele la petición a medias.
    private discardUploadOnServer(uploadId: string | null): void {
        if (!uploadId || !this.myuuid) {
            return;
        }
        this.apiDx29ServerService.deleteUpload(uploadId, this.myuuid).subscribe({
            next: () => this.lauchEvent('Upload deleted'),
            error: () => undefined
        });
    }

    // Tras un análisis el conjunto de ficheros queda congelado: añadir o quitar
    // uno obliga a repetir el análisis completo con un uploadId nuevo.
    private invalidateAnalysis(): void {
        this.filesAnalyzed = false;
        this.clearUploadReference();
    }

    private getFileKey(file: File): string {
        return `${file.name}:${file.size}:${file.lastModified}`;
    }

    private getFileResultKey(
        name: string,
        size: number | undefined,
        isImage: boolean
    ): string | null {
        return Number.isFinite(size)
            ? `${isImage ? 'image' : 'document'}:${name}:${size}`
            : null;
    }

    getFileProcessingStatus(file: File): MultimodalFileStatus {
        return this.fileProcessingStatuses.get(this.getFileKey(file)) || 'pending';
    }

    getFileStatusIcon(file: File): string {
        const icons: Record<MultimodalFileStatus, string> = {
            pending: 'fa-clock-o',
            processing: 'fa-spinner fa-spin',
            completed: 'fa-check-circle',
            warning: 'fa-exclamation-triangle',
            error: 'fa-times-circle'
        };
        return icons[this.getFileProcessingStatus(file)];
    }

    getFileStatusLabel(file: File): string {
        const status = this.getFileProcessingStatus(file);
        const labels: Record<MultimodalFileStatus, [string, string]> = {
            pending: ['generics.Waiting', 'Pending'],
            processing: ['progress.processing', 'Processing...'],
            completed: ['diagnosis.Analysis completed', 'Completed'],
            warning: ['generics.Warning', 'Warning'],
            error: ['generics.error try again', 'Failed']
        };
        return this.translatedProgressMessage(...labels[status]);
    }

    private setAllFileStatuses(status: MultimodalFileStatus): void {
        this.selectedFiles.forEach(file =>
            this.fileProcessingStatuses.set(this.getFileKey(file), status)
        );
    }

    private cancelMultimodalRun(runId: number): void {
        if (runId !== this.activeMultimodalRun) {
            return;
        }
        const shouldResetStatuses = !this.multimodalPreprocessingCompleted;
        this.activeMultimodalRun += 1;
        this.multimodalRequestSubscription?.unsubscribe();
        this.multimodalRequestSubscription = null;
        this.awaitingMultimodalPreprocessing = false;
        if (this.webSocket) {
            this.webSocket.close();
            this.webSocket = null;
        }
        this.isWebSocketConnected = false;
        this.callingAI = false;
        if (shouldResetStatuses) {
            this.setAllFileStatuses('pending');
        }
    }

    private applyFileProcessingResults(response: any): void {
        const resultByKey = new Map<string, MultimodalFileStatus>();
        const fallbackByName = new Map<string, MultimodalFileStatus[]>();
        const addResult = (
            name: string,
            size: number | undefined,
            isImage: boolean,
            status: MultimodalFileStatus
        ) => {
            const key = this.getFileResultKey(name, size, isImage);
            if (key) {
                resultByKey.set(key, status);
            }
            const fallbackKey = `${isImage ? 'image' : 'document'}:${name}`;
            const statuses = fallbackByName.get(fallbackKey) || [];
            statuses.push(status);
            fallbackByName.set(fallbackKey, statuses);
        };

        (Array.isArray(response?.documents) ? response.documents : [])
            .forEach((document: {
                name?: string;
                size?: number;
                status?: string;
            }) => {
                if (document.name) {
                    addResult(
                        document.name,
                        document.size,
                        false,
                        document.status === 'succeeded' ? 'completed' : 'error'
                    );
                }
            });
        (Array.isArray(response?.imageRouting) ? response.imageRouting : [])
            .forEach((image: {
                name?: string;
                size?: number;
                route?: string;
                fallbackReason?: string;
            }) => {
                if (image.name) {
                    addResult(
                        image.name,
                        image.size,
                        true,
                        image.route === 'not_medical' ||
                            (image.fallbackReason != null &&
                            UndiagnosedPageComponent.IMAGE_WARNING_REASONS
                                .includes(image.fallbackReason))
                            ? 'warning'
                            : 'completed'
                    );
                }
            });

        this.selectedFiles.forEach(file => {
            const isImage =
                UndiagnosedPageComponent.SUPPORTED_IMAGE_TYPES.includes(file.type);
            const exactKey = this.getFileResultKey(
                file.name,
                file.size,
                isImage
            );
            const fallbackKey =
                `${isImage ? 'image' : 'document'}:${file.name}`;
            const fallbackStatuses = fallbackByName.get(fallbackKey) || [];
            const status = (exactKey ? resultByKey.get(exactKey) : undefined) ||
                fallbackStatuses.shift();
            // Sin resultado no inventamos un aviso: se conserva lo que hubiera.
            if (status) {
                this.fileProcessingStatuses.set(this.getFileKey(file), status);
            }
        });
    }

    // El servidor ya no encuentra la subida (24 h): hay que volver a analizar.
    private resetExpiredUpload(): void {
        this.selectedFiles
            .filter(file => UndiagnosedPageComponent.SUPPORTED_IMAGE_TYPES.includes(file.type))
            .forEach(file => {
                this.fileProcessingStatuses.set(this.getFileKey(file), 'pending');
            });
        this.invalidateAnalysis();
    }

    private reportFailedDocuments(documents: unknown): void {
        this.failedDocumentNames = Array.isArray(documents)
            ? documents
                .filter((document: { status?: string; name?: string }) =>
                    document?.status === 'failed' && !!document.name
                )
                .map((document: { name: string }) => document.name)
            : [];

        if (this.failedDocumentNames.length === 0) {
            return;
        }

        const htmlContainer = Swal.getHtmlContainer();
        if (!htmlContainer || htmlContainer.querySelector('#partial-document-warning')) {
            return;
        }

        const warning = this.renderer.createElement('div');
        this.renderer.setAttribute(warning, 'id', 'partial-document-warning');
        this.renderer.setAttribute(warning, 'role', 'alert');
        this.renderer.addClass(warning, 'alert');
        this.renderer.addClass(warning, 'alert-warning');
        this.renderer.addClass(warning, 'mt-3');
        this.renderer.addClass(warning, 'mb-0');
        this.renderer.addClass(warning, 'text-start');
        const message = this.translate.instant('generics.documentPartialFailure', {
            files: this.failedDocumentNames.join(', ')
        });
        this.renderer.appendChild(warning, this.renderer.createText(message));
        this.renderer.appendChild(htmlContainer, warning);
    }

    constructor(private http: HttpClient, public translate: TranslateService, private modalService: NgbModal, private apiDx29ServerService: ApiDx29ServerService, private clipboard: Clipboard, private eventsService: EventsService, public insightsService: InsightsService, private analyticsService: AnalyticsService, private renderer: Renderer2, private route: ActivatedRoute, private router: Router, private uuidService: UuidService, private brandingService: BrandingService, private iframeParamsService: IframeParamsService, private intentEnrichmentService: IntentEnrichmentService, public countryContext: CountryContextService, private donatePromptService: DonatePromptService, @Inject(PLATFORM_ID) private platformId: Object) {
        this.initialize();
    }

    private initialize() {
        const isBrowser = isPlatformBrowser(this.platformId);
        this._startTime = Date.now();
        this.myuuid = this.uuidService.getUuid();
        if (isBrowser) {
            this.lauchEvent("Init Page");
        }
        this.currentStep = 1;
        // Asegurar estado inicial sin diagnósticos
        this.eventsService.broadcast('hasDiagnostics', false);
        if (isBrowser) {
            this.loadSponsors();
            this.loadingIP();
        }
        
        // Inicializar el placeholder con el idioma correcto
        this.fullPlaceholderText = this.translate.instant('land.Placeholder help');
        //get the language from the session
        this.lang = isBrowser ? LangService.getValidLangFromStorage() : 'en';
    }

    private setLangFromSession(lang: string) {
        this.lang = lang;
    }

    loadingIP() {
        void this.countryContext.ready();
        this.subscription.add(this.apiDx29ServerService.getInfoLocation()
            .subscribe((res: any) => {
                if (res.timezone) {
                    this.timezone = res.timezone;
                } else {
                    this.insightsService.trackException(res);
                }
            }, (err) => {
                console.log(err);
                this.insightsService.trackException(err);
            }));
    }

    loadSponsors() {
        this.subscription.add(this.http.get('assets/jsons/sponsors.json')
            .subscribe((res: any) => {
                this.sponsors = res;
            }, (err) => {
                this.insightsService.trackException(err);
                console.log(err);
            }));
    }

    async goPrevious(keepFiles = false) {
        this.topRelatedConditions = [];
        this.currentStep = 1;
        // Notificar que ya no hay diagnósticos activos
        this.eventsService.broadcast('hasDiagnostics', false);
        await this.delay(200);
        document.getElementById('initsteps')?.scrollIntoView({ behavior: "smooth" });
        this.clearText();
        this.filesAnalyzed = false;
        if (!keepFiles) {
            this.selectedFiles = [];
            this.fileProcessingStatuses.clear();
        }
        this.failedDocumentNames = [];
        this.notMedicalImageNames = [];
        this.lastMultimodalCorrelationId = '';
    }

    async newPatient() {
        this.medicalTextOriginal = '';
        this.medicalTextEng = '';
        this.resultAnonymized = '';
        this.copyResultAnonymized = '';
        this.hasAnonymize = false;
        this.caseTextMasked = false;
        this.loadMoreDiseases = false;
        this.diseaseListEn = [];
        this.diseaseListText = '';
        this.inferredProfile = null;
        this.forceDiagnosisNext = false;
        this.advancedUsedForCase = false;
        this.pendingAdvanced = null;
        this.resultsAreAdvanced = false;
        this.followUpQuestions = [];
        this.followUpAnswers = {};
        this.showFollowUpQuestions = false;
        this.hypothesisFollowUpDisease = '';
        this.clearUploadReference();
        this.goPrevious();
    }

    confirmNewPatient(): void {
        const config = this.brandingService.getBrandingConfig();
        Swal.fire({
            title: this.translate.instant('land.Leaving report title'),
            text: this.translate.instant('land.Leaving report message'),
            icon: 'warning',
            showCancelButton: true,
            confirmButtonColor: config?.colors.primary || '#B30000',
            cancelButtonColor: '#B0B6BB',
            confirmButtonText: this.translate.instant('land.Start over'),
            cancelButtonText: this.translate.instant('land.Stay on report'),
            reverseButtons: true
        }).then((result) => {
            if (result.value) {
                this.newPatient();
            }
        });
    }

    getElapsedSeconds() {
        var endDate = Date.now();
        var seconds = (endDate - this._startTime) / 1000;
        return seconds;
    };

    trackDonateClick(context: 'results' | 'export'): void {
        this.lauchEvent(`Donate click - ${context}`);
    }

    private updateDonateVisibility(): void {
        this.shouldShowDonate = this.brandingService.shouldShowResultsDonate();
        this.showCollaborationLink = this.brandingService.isDonationTenant();
        this.donateLink = this.brandingService.getDonateUrl('results') || this.donateLink;
        this.donateExportLink = this.brandingService.getDonateUrl('export') || this.donateExportLink;
        const config = this.brandingService.getBrandingConfig();
        this.shouldShowQuestionsPage = config?.links?.beta === true;
    }

    // category va a App Insights tal cual. gaCategory es el nombre para GA4 cuando category
    // lleva el diagnóstico o datos del iframe; con null el evento no va a GA4. myuuid no
    // llega a GA4 (AnalyticsService solo le pasa algunas propiedades).
    lauchEvent(category: string, gaCategory: string | null = category) {
        var secs = this.getElapsedSeconds();
        const eventProperties = {
            'myuuid': this.myuuid,
            'event_label': secs,
            'elapsed_seconds': secs
        };

        // Usar el nuevo servicio de analytics unificado
        this.analyticsService.trackEvent(category, eventProperties, gaCategory);

        // Mantener compatibilidad con el código existente para eventos específicos (solo App Insights)
        if (category == "Info Disease") {
            var subcate = 'Info Disease - ' + this.selectedDisease;
            this.analyticsService.trackEvent(subcate, eventProperties, null);
            subcate = 'Info quest - ' + this.selectedDisease + ' - ' + this.selectedQuestion;
            this.analyticsService.trackEvent(subcate, eventProperties, null);
        }
    }

    ngOnInit() {
        this.updateDonateVisibility();
        this.brandingService.brandingConfig$.subscribe(() => {
            this.updateDonateVisibility();
        });

        this.loadTranslations();
        
        // Track page view para la página principal
        if (isPlatformBrowser(this.platformId)) {
            this.analyticsService.trackPageView('Undiagnosed Page', {
              isInIframe: this.isInIframe,
              hasIframeParams: Object.keys(this.iframeParams).length > 0
            });
        }
        
        // Detectar si estamos en iframe
        this.isInIframe = this.iframeParamsService.getIsInIframe();
        
        // Capturar parámetros de todas las fuentes (URL directa, fragment, iframe, postMessage)
        this.iframeParamsService.params$.subscribe(params => {
            this.iframeParams = params;
            
            // Procesar texto médico pre-cargado (desde cualquier fuente: URL directa, iframe, postMessage)
            if (params.medicalText) {
                this.medicalTextOriginal = params.medicalText;
                setTimeout(() => {
                    const hiddenButton = document.getElementById('hiddenCheckPopupButton');
                    if (hiddenButton) {
                        (hiddenButton as HTMLElement).click();
                    }
                }, 500);
            }
            
            // Enviar evento de analytics si hay parámetros
            if (Object.keys(params).length > 0) {
                this.trackParametersReceived(params);
            }
        });

        this.subscribeToEvents();
        
        // Forzar la actualización del placeholder con el idioma actual
        if (isPlatformBrowser(this.platformId)) {
            setTimeout(() => {
                this.fullPlaceholderText = this.translate.instant('land.Placeholder help');
                if (this.consumePendingInput()) {
                    this.resizeTextArea();
                } else {
                    this.startTypingAnimation();
                }
            }, 200);
        }
    }

    loadTranslations() {
        this.translate.get('land.Symptoms').subscribe((res: string) => {
            this.symtpmsLabel = res;
        });
        
        this.questions = DIAGNOSTIC_GUIDANCE_QUESTIONS;
        this.options = { id: 1, value: this.translate.instant("land.option1"), label: this.translate.instant("land.labelopt1"), description: this.translate.instant("land.descriptionopt1") };
    }

    subscribeToEvents() {
        this.eventsService.on('changelang', async (lang: string) => {
            this.lang = lang;
            this.loadTranslations();
            if (this.currentStep == 2 && this.topRelatedConditions.length>0) {
                this.translate.onLangChange.pipe(first()).subscribe(() => {
                    console.log('lang: '+lang);
                    const config = this.brandingService.getBrandingConfig();
                    Swal.fire({
                        title: this.translate.instant("land.Language has changed"),
                        text: this.translate.instant("land.Do you want to start over"),
                        icon: 'info',
                        showCancelButton: true,
                        confirmButtonColor: config?.colors.primary || '#B30000',
                        cancelButtonColor: '#B0B6BB',
                        confirmButtonText: this.translate.instant("generics.Yes"),
                        cancelButtonText: this.translate.instant("generics.No"),
                        showLoaderOnConfirm: true,
                        allowOutsideClick: false,
                        reverseButtons: true
                    }).then((result) => {
                        if (result.value) {
                            this.newPatient();
                            setTimeout(() => {
                                this.fullPlaceholderText = this.translate.instant('land.Placeholder help');
                                this.startTypingAnimation();
                            }, 200);
                        }
                    });
                });
                
            }
        });
        this.eventsService.on('backEvent', async (event: any) => {
            console.log(event);
            console.log(this.currentStep);
            console.log(this.topRelatedConditions.length);
            if (this.currentStep == 2 && this.topRelatedConditions.length>0) {
                //ask for confirmation
                const config = this.brandingService.getBrandingConfig();
                Swal.fire({
                    title: this.translate.instant("land.Leaving report title"),
                    text: this.translate.instant("land.Leaving report message"),
                    icon: 'info',
                    showCancelButton: true,
                    confirmButtonColor: config?.colors.primary || '#B30000',
                    cancelButtonColor: '#B0B6BB',
                    confirmButtonText: this.translate.instant("land.Start over"),
                    cancelButtonText: this.translate.instant("land.Stay on report"),
                    showLoaderOnConfirm: true,
                    allowOutsideClick: false,
                    reverseButtons: true
                }).then((result) => {
                    if (result.value) {
                        this.newPatient();
                    } else {
                        history.pushState({ step: 2 }, 'DxGPT');
                    }
                });
            }else if(this.currentStep == 1 && this.selectedFiles.length > 0){
                const config = this.brandingService.getBrandingConfig();
                Swal.fire({
                    title: this.translate.instant("land.Do you want to start over"),
                    icon: 'info',
                    showCancelButton: true,
                    confirmButtonColor: config?.colors.primary || '#B30000',
                    cancelButtonColor: '#B0B6BB',
                    confirmButtonText: this.translate.instant("generics.Yes"),
                    cancelButtonText: this.translate.instant("generics.No"),    
                    showLoaderOnConfirm: true,
                    allowOutsideClick: false,
                    reverseButtons: true
                }).then((result) => {
                    if (result.value) {
                        this.newPatient();
                    }
                });
            }
        });

        this.eventsService.on('loadLang', async (lang: string) => {
            this.setLangFromSession(lang);
        });
        
        // Suscribirse explícitamente a los cambios de idioma del servicio de traducción
        this.subscription.add(
            this.translate.onLangChange.subscribe((event) => {
                this.fullPlaceholderText = this.translate.instant('land.Placeholder help');
                if (!this.medicalTextOriginal || this.medicalTextOriginal.trim() === '') {
                    this.startTypingAnimation();
                }
            })
        );
    }

    delay(ms: number) {
        return new Promise(resolve => setTimeout(resolve, ms));
    }

    // Un doble toque durante la espera de startSearchAfterPaint() no debe lanzar dos búsquedas
    private searchStarting = false;

    /**
     * Deja que el navegador pinte la respuesta al toque antes de montar la pantalla siguiente
     * (aviso, Swal o progreso del análisis). El INP mide hasta ese primer pintado: sin esta espera
     * incluía el render completo de la pantalla nueva (~250 ms en móvil). El usuario ve lo mismo,
     * un frame después. Devuelve false si ya hay una búsqueda arrancando.
     */
    private async startSearchAfterPaint(): Promise<boolean> {
        if (this.searchStarting) {
            return false;
        }
        this.searchStarting = true;
        await afterNextPaint();
        this.searchStarting = false;
        return true;
    }

    changeTerm($event: any) {
        if ($event.checked) {
            localStorage.setItem('hideIntroLogins', 'true')
        } else {
            localStorage.setItem('hideIntroLogins', 'false')
        }
    }

    showOptions() {
        this.terms2 = !this.terms2;
        if (this.terms2) {
            localStorage.setItem('hideIntroLogins', 'true')
        } else {
            localStorage.setItem('hideIntroLogins', 'false')
        }
    }

    showPanelIntro(content: any) {
        if (this.modalReference != undefined) {
            this.modalReference.close();
        }
        let ngbModalOptions: NgbModalOptions = {
            backdrop: 'static',
            keyboard: false,
            windowClass: 'ModalClass-sm'
        };
        this.modalReference = this.modalService.open(content, ngbModalOptions);
    }

    ngOnDestroy() {
        this.componentDestroyed = true;
        this.stopProgressCreep();
        this.activeMultimodalRun += 1;
        this.multimodalRequestSubscription?.unsubscribe();
        this.multimodalRequestSubscription = null;
        
        // Limpiar el intervalo de typing
        if (this.typingInterval) {
            clearInterval(this.typingInterval);
        }
        if (this.a11yFocusTimeout) {
            clearTimeout(this.a11yFocusTimeout);
        }
        
        // Limpiar WebSocket
        if (this.webSocket) {
            this.webSocket.close();
            this.webSocket = null;
        }
        
        // Al salir de la pagina ya no hay diagnostico que proteger (evita que el guard quede activo en otras rutas)
        this.eventsService.broadcast('hasDiagnostics', false);

        // Desuscribirse de los eventos
        this.eventsService.off('changelang');
        this.eventsService.off('backEvent');
        this.eventsService.off('loadLang');
        
        // Cancelar todas las suscripciones
        this.subscription.unsubscribe();
    }

    // Métodos para WebSocket/PubSub

    // Sin WebSocket no se pide el diagnóstico. Cuando falla al abrir (red móvil
    // lenta, proxy o cortafuegos que corta el wss), volver a pulsar suele bastar:
    // en noviembre de 2026, cuatro de cada cinco que volvían a intentarlo
    // tenían su diagnóstico, pero uno de cada cinco ni lo intentaba.
    // Se reintenta una vez sola antes de mostrar el error.
    //
    // Si falla con WebSocketConnectCancelled, quien llama se retira en silencio:
    // otra petición sigue adelante o ya no hay nada que mostrar.
    private async connectWebSocket(
        expectedMultimodalRun?: number
    ): Promise<void> {
        const seq = ++this.wsConnectSeq;
        const flow = expectedMultimodalRun !== undefined ? 'multimodal' : 'diagnose';
        const startedAt = Date.now();
        let firstError: Error;
        try {
            await this.openWebSocket(
                seq,
                expectedMultimodalRun,
                UndiagnosedPageComponent.WS_CONNECT_TIMEOUT_MS
            );
            return;
        } catch (error) {
            firstError = this.asConnectionError(error);
        }
        let cancelled = this.connectCancellation(seq, expectedMultimodalRun, firstError);
        if (cancelled) {
            this.trackWebSocketCancelled(cancelled, flow, 1);
            throw cancelled;
        }
        const firstAttemptMs = Date.now() - startedAt;
        await new Promise((resolve) =>
            setTimeout(resolve, UndiagnosedPageComponent.WS_RETRY_DELAY_MS)
        );
        cancelled = this.connectCancellation(seq, expectedMultimodalRun, null);
        if (cancelled) {
            this.trackWebSocketCancelled(cancelled, flow, 1);
            throw cancelled;
        }
        try {
            await this.openWebSocket(
                seq,
                expectedMultimodalRun,
                UndiagnosedPageComponent.WS_RETRY_TIMEOUT_MS
            );
            this.trackWebSocketRetry(flow, firstError, firstAttemptMs, null);
        } catch (error) {
            const retryError = this.asConnectionError(error);
            cancelled = this.connectCancellation(seq, expectedMultimodalRun, retryError);
            if (cancelled) {
                this.trackWebSocketCancelled(cancelled, flow, 2);
                throw cancelled;
            }
            this.trackWebSocketRetry(flow, firstError, firstAttemptMs, retryError);
            throw retryError;
        }
    }

    // Por qué este intento ya no sirve, o null si sigue vigente y el error
    // (si lo hay) es de verdad de la conexión.
    private connectCancellation(
        seq: number,
        expectedMultimodalRun: number | undefined,
        error: Error | null
    ): WebSocketConnectCancelled | null {
        if (this.componentDestroyed) {
            return new WebSocketConnectCancelled('destroyed');
        }
        if (seq !== this.wsConnectSeq) {
            return new WebSocketConnectCancelled('superseded');
        }
        if (
            expectedMultimodalRun !== undefined &&
            expectedMultimodalRun !== this.activeMultimodalRun
        ) {
            return new WebSocketConnectCancelled('cancelled');
        }
        return error instanceof WebSocketConnectCancelled ? error : null;
    }

    // Para comprobar que dejan de solaparse conexiones (antes salían como
    // «Multimodal analysis cancelled» o «WebSocket connection failed»).
    private trackWebSocketCancelled(
        cancelled: WebSocketConnectCancelled,
        flow: string,
        attempt: number
    ): void {
        if (cancelled.reason === 'destroyed') {
            return;
        }
        this.insightsService.trackEvent('WebSocketConnectCancelled', {
            myuuid: this.myuuid,
            reason: cancelled.reason,
            flow,
            attempt
        });
    }

    // HttpErrorResponse no es un Error: String() daría "[object Object]".
    private asConnectionError(error: unknown): Error {
        return error instanceof Error
            ? error
            : new Error((error as any)?.message || String(error));
    }

    // Si el reintento sale bien no hay excepción, solo este evento; si sale mal,
    // el error que ve el usuario se sigue registrando como excepción.
    private trackWebSocketRetry(
        flow: string,
        firstError: Error,
        firstAttemptMs: number,
        retryError: Error | null
    ): void {
        this.insightsService.trackEvent('WebSocketConnectRetry', {
            myuuid: this.myuuid,
            flow,
            recovered: retryError ? 'false' : 'true',
            firstError: firstError.message,
            retryError: retryError?.message || '',
            firstAttemptMs,
            online: typeof navigator !== 'undefined' ? String(navigator.onLine) : ''
        });
    }

    private openWebSocket(
        seq: number,
        expectedMultimodalRun: number | undefined,
        timeoutMs: number
    ): Promise<void> {
        return new Promise(async (resolve, reject) => {
            // La promesa tiene que resolverse siempre: si el socket se descarta
            // al cancelar, el await de analyzeMultimodal quedaría colgado.
            let settled = false;
            // Si otra conexión más reciente cierra este socket mientras abre, el
            // navegador lo cuenta como error; no es un fallo de la red.
            const failure = (message: string): Error =>
                this.connectCancellation(seq, expectedMultimodalRun, null) ||
                new Error(message);
            let socket: WebSocket | null = null;
            let timer: ReturnType<typeof setTimeout> | null = null;
            const settle = () => {
                settled = true;
                if (timer) {
                    clearTimeout(timer);
                    timer = null;
                }
            };
            const failConnection = (error: Error) => {
                if (settled) {
                    return;
                }
                settle();
                // Un socket que no llegó a abrirse no puede quedar vivo: si abriera
                // tarde recibiría mensajes de un intento que ya se dio por fallido.
                if (socket) {
                    if (this.webSocket === socket) {
                        this.webSocket = null;
                        this.isWebSocketConnected = false;
                    }
                    socket.close();
                }
                reject(error);
            };

            try {
                // Un intento ya retirado no puede cerrar el socket de otro
                const staleAtStart = this.connectCancellation(seq, expectedMultimodalRun, null);
                if (staleAtStart) {
                    failConnection(staleAtStart);
                    return;
                }
                // Cerrar conexión existente si la hay
                if (this.webSocket) {
                    this.webSocket.close();
                    this.webSocket = null;
                }

                // Obtener token de conexión
                const response = await this.apiDx29ServerService.negotiatePubSub(this.myuuid).toPromise();
                const staleAfterNegotiate = this.connectCancellation(seq, expectedMultimodalRun, null);
                if (staleAfterNegotiate) {
                    failConnection(staleAfterNegotiate);
                    return;
                }
                const { url } = response as any;

                // Crear conexión WebSocket
                const ws = new WebSocket(url);
                socket = ws;
                this.webSocket = ws;

                ws.onopen = () => {
                    if (settled) {
                        ws.close();
                        return;
                    }
                    if (this.webSocket !== ws) {
                        // Alguien soltó el socket mientras abría (cancelar, salir)
                        ws.close();
                        failConnection(
                            this.connectCancellation(seq, expectedMultimodalRun, null) ||
                                new WebSocketConnectCancelled('cancelled')
                        );
                        return;
                    }
                    //console.log('WebSocket connected');
                    this.isWebSocketConnected = true;
                    settle();
                    resolve();
                };

                ws.onmessage = (event) => {
                    if (this.webSocket !== ws) {
                        return;
                    }
                    this.handleWebSocketMessage(event);
                };

                ws.onerror = (error) => {
                    //console.error('WebSocket error:', error);
                    if (this.webSocket === ws) {
                        this.isWebSocketConnected = false;
                    }
                    failConnection(failure('WebSocket connection failed'));
                };

                ws.onclose = (event) => {
                    //console.log('WebSocket disconnected', event.code, event.reason);
                    if (this.webSocket === ws) {
                        this.isWebSocketConnected = false;
                    }
                    failConnection(failure('WebSocket connection closed'));
                };

                // Azure Web PubSub es otro host: en móvil lento el TLS tarda
                timer = setTimeout(
                    () => failConnection(failure('WebSocket connection timeout')),
                    timeoutMs
                );

            } catch (error) {
                failConnection(this.asConnectionError(error));
            }
        });
    }

    private handleWebSocketMessage(event: MessageEvent) {
        try {
            const message = JSON.parse(event.data);
            
            switch (message.type) {
                case 'progress':
                    this.serverProgressReceived = true;
                    this.updateWebSocketProgress(message.percentage, message.message, message.step);
                    break;

                case 'preprocessing':
                    this.serverProgressReceived = true;
                    this.applyMultimodalPreprocessing(message.data || {});
                    break;
                    
                case 'result':
                    // Resultado final recibido via WebSocket
                    Swal.close();
                    this.webSocket?.close();
                    this.webSocket = null;
                    this.processAiSuccess(message.data, null);
                    this.lastMultimodalCorrelationId = '';
                    break;
                    
                case 'error':
                    // Error recibido via WebSocket
                    Swal.close();
                    this.webSocket?.close();
                    this.webSocket = null;
                    // Asegurar que message.data existe, si no, pasar un objeto vacío
                    this.handleWebSocketError(message.data || {});
                    break;
            }
        } catch (error) {
            console.error('Error parsing WebSocket message:', error);
            // Si hay un error al parsear, también debemos manejar el error
            Swal.close();
            this.webSocket?.close();
            this.webSocket = null;
            this.handleWebSocketError(error || {});
        }
    }

    private translatedProgressMessage(key: string, fallback: string): string {
        const translated = this.translate.instant(key);
        return translated && translated !== key ? translated : fallback;
    }

    private getProgressMessage(phase: string): string {
        const messages: Record<string, string> = {
            'connection': this.translatedProgressMessage('progress.connecting', 'Connecting...'),
            'extract_documents': this.translatedProgressMessage('progress.extract_documents', 'Extracting documents...'),
            'classify_images': this.translatedProgressMessage('progress.prepare_images', 'Preparing images...'),
            'summarize_input': this.translatedProgressMessage('progress.summarize_input', 'Generating medical summary...'),
            'translation': this.translatedProgressMessage('progress.translating', 'Translating description...'),
            'medical_question': this.translatedProgressMessage('progress.medical_question', 'Asking medical questions...'),
            'ai_processing': this.translatedProgressMessage('progress.analyzing', 'Analyzing symptoms with AI...'),
            'ai_details': this.translatedProgressMessage('progress.getting_details', 'Getting diagnosis details...'),
            'anonymization': this.translatedProgressMessage('progress.anonymizing', 'Anonymizing personal information...'),
            'finalizing': this.translatedProgressMessage('progress.finalizing', 'Finalizing diagnosis...')
        };
        
        return messages[phase] ||
            this.translatedProgressMessage('progress.processing', 'Processing...');
    }

    // Progreso de la subida de ficheros. Va en su propia línea y no en la barra
    // principal: la barra la gobierna el servidor y solo empieza cuando la
    // subida ha terminado.
    private showUploadProgress(loaded: number, total?: number): void {
        const line = document.getElementById('upload-progress');
        if (!line || !total) {
            return;
        }
        if (loaded >= total) {
            this.hideUploadProgress();
            return;
        }
        const toMB = (bytes: number) => (bytes / (1024 * 1024)).toFixed(1);
        const params = {
            percent: Math.floor((loaded / total) * 100),
            loaded: toMB(loaded),
            total: toMB(total)
        };
        const translated = this.translate.instant('progress.uploading', params);
        line.textContent = translated && translated !== 'progress.uploading'
            ? translated
            : `Uploading files... ${params.percent}% (${params.loaded} / ${params.total} MB)`;
        line.style.display = 'block';
    }

    private hideUploadProgress(): void {
        const line = document.getElementById('upload-progress');
        if (line) {
            line.style.display = 'none';
        }
        document.getElementById('upload-slow-warning')?.remove();
    }

    private updateWebSocketProgress(progress: number, message: string, phase?: string) {
        const displayMessage = phase ? this.getProgressMessage(phase) : message;
        this.stopProgressCreep();
        // Una pasada nueva empieza en «conectando»; dentro de ella la barra no retrocede
        // aunque el avance simulado haya ido por delante del servidor
        if (phase === 'connection') {
            this.progressShown = progress;
        } else {
            progress = Math.max(progress, this.progressShown);
        }
        this.setProgressBar(progress);
        const progressMessage = document.getElementById('progress-message');
        if (progressMessage) {
            progressMessage.textContent = displayMessage;
        }
        // Mientras el modelo analiza (de 30 % a 80 % no llega nada del servidor, y con
        // Sol o el análisis en profundidad son 15–40 s) la barra sigue avanzando despacio
        if (phase === 'ai_processing') {
            this.startProgressCreep(progress);
        }
    }

    private setProgressBar(progress: number) {
        this.progressShown = progress;
        const progressBar = document.getElementById('progress-bar');
        const progressPercentage = document.getElementById('progress-percentage');
        if (progressBar) {
            progressBar.style.width = progress + '%';
        }
        if (progressPercentage) {
            progressPercentage.textContent = Math.round(progress) + '%';
        }
    }

    // Se acerca a PROGRESS_CREEP_MAX sin llegar nunca: a los 20 s va por el 60 %, a los
    // 40 s por el 71 % y a los 60 s por el 75 %. El siguiente paso real del servidor es el 80 %.
    private static readonly PROGRESS_CREEP_MAX = 78;

    private startProgressCreep(from: number) {
        this.progressCreep.start(from, UndiagnosedPageComponent.PROGRESS_CREEP_MAX);
    }

    private stopProgressCreep() {
        this.progressCreep.stop();
    }

    private handleWebSocketError(error: any) {
        //console.error('WebSocket error:', error);
        const messageKeyByType: Record<string, string> = {
            DESCRIPTION_TOO_SHORT: 'generics.minDescriptionLength',
            INVALID_DIAGNOSE_INPUT: 'generics.Invalid request format or content',
            SUMMARY_INPUT_REJECTED: 'generics.Invalid request format or content',
            INPUT_TOO_LARGE: 'generics.inputTooLarge',
            DOCUMENT_PAGE_LIMIT_EXCEEDED: 'generics.documentPageLimitExceeded',
            NO_DOCUMENT: 'generics.documentUnreadable',
            NO_MEDICAL_IMAGE: 'generics.imageNotMedical',
            ADVANCED_MODEL_UNAVAILABLE: 'diagnosis.advanced.errorUnavailable',
            ADVANCED_MODEL_REFUSED: 'diagnosis.advanced.errorRefused',
            ADVANCED_MODEL_REJECTED: 'diagnosis.advanced.errorRefused',
            ADVANCED_IMAGE_TOO_LARGE: 'diagnosis.advanced.errorImageTooLarge'
        };
        let msgError = this.translate.instant(
            messageKeyByType[error?.type] || 'generics.error try again'
        );
        if (this.pendingAdvanced) {
            // Los resultados anteriores siguen en pantalla. Si fue algo pasajero se puede
            // volver a intentar; si el modelo se negó o la petición no puede pasar, no.
            this.lauchEvent('Advanced error');
            const finalCodes = ['ADVANCED_MODEL_REFUSED', 'ADVANCED_MODEL_REJECTED', 'ADVANCED_IMAGE_TOO_LARGE'];
            if (!finalCodes.includes(error?.type)) {
                this.advancedUsedForCase = false;
            }
            this.pendingAdvanced = null;
        }
        const correlationId = this.getSafeCorrelationId(
            error?.correlationId || this.lastMultimodalCorrelationId
        );
        if (correlationId) {
            msgError += `<br><small>ID: ${correlationId}</small>`;
        }
        this.lastMultimodalCorrelationId = '';
        if (this.multimodalRequestSubscription || this.awaitingMultimodalPreprocessing) {
            this.multimodalRequestSubscription?.unsubscribe();
            this.multimodalRequestSubscription = null;
            this.awaitingMultimodalPreprocessing = false;
            this.activeMultimodalRun += 1;
            // Si el preprocesado ya había terminado, el fallo es del
            // diagnóstico y los archivos conservan su resultado real.
            if (!this.multimodalPreprocessingCompleted) {
                this.setAllFileStatuses('error');
            }
        }
        this.showError(msgError, error);
        this.callingAI = false;
    }

    copyText(par: string) {
        if (this.modalReference != undefined) {
            this.modalReference.close();
            this.modalReference = undefined;
        }
        if (par == 'opt1') {
            this.medicalTextOriginal = this.translate.instant("land.p1.1")
        } else {
            this.medicalTextOriginal = this.translate.instant("land.p1.2")
        }
        document.getElementById('initsteps')?.scrollIntoView({ behavior: "smooth" });
        this.resizeTextArea();
    }

    clearText() {
        this.differentialTextOriginal = '';
        this.differentialTextTranslated = '';
        this.copyMedicalText = '';
        this.showErrorCall1 = false;
        this.clearUploadReference();
        document.getElementById("textarea1")?.setAttribute("style", "height:50px;overflow-y:hidden; width: 100%;");
        this.resizeTextArea();
    }

    async checkPopup(contentIntro: any) {
        if (!(await this.startSearchAfterPaint())) {
            return;
        }
        this.showErrorCall1 = false;
        if (this.callingAI || (!this.hasDiagnosticImages && this.medicalTextOriginal.length < 15)) {
            this.showErrorCall1 = true;
            let text = this.translate.instant("land.required");
            if (this.medicalTextOriginal.length > 0) {
                let introText = this.translate.instant("land.charactersleft", {
                    value: (15 - this.medicalTextOriginal.length)
                });
                text = text + '<br><br>' + introText;
            }
            let introText2 = this.translate.instant("land.recommended");
            text = text + '<br><br>' + introText2;
            this.showValidationError(
                text,
                this.callingAI ? 'request_in_progress' : 'description_too_short'
            );
            return;
        }
        let characters = this.countCharacters(this.medicalTextOriginal);
        if (characters > 400000) {
            Swal.fire({
              title: this.translate.instant("generics.textTooLongMax"),
              text: this.translate.instant("generics.textTooLongMaxModel"),
              icon: 'info',
              confirmButtonText: 'Ok'
            });
            return;
          }
        if(characters > 8000) {
            let errorMessage = this.translate.instant("generics.excessCharacters", {
                excessCharacters: characters
            });
            this.insightsService.trackEvent(errorMessage);
            Swal.fire({
                title: this.translate.instant("generics.textTooLongMax"),
                html: this.translate.instant("generics.textTooLongMaxMessage") + '<br><br>' + this.translate.instant("generics.recommendedLength") + '<br><br>' + this.translate.instant("generics.aiSummaryWarning"),
                icon: 'info',
                showDenyButton: true,
                confirmButtonText: this.translate.instant("generics.ShortenWithAI"),
                denyButtonText: this.translate.instant("generics.Shorten"),
                allowOutsideClick: false
            }).then((result) => {
                if (result.isConfirmed) {
                    this.callAIForSummary('new');
                } else if (result.isDenied) {
                    this.scrollTo();
                }
            });
            return;
        }

        if(characters > 3000) {
            Swal.fire({
                title: this.translate.instant("generics.textTooLong"),
                html: this.translate.instant("generics.textTooLongOptions") + '<br><br>' + this.translate.instant("generics.aiSummaryWarning"),
                icon: 'info',
                showCancelButton: true,
                showDenyButton: true,
                confirmButtonText: this.translate.instant("generics.Continue"),
                denyButtonText: this.translate.instant("generics.ShortenWithAI"),
                cancelButtonText: this.translate.instant("generics.Shorten"),
                allowOutsideClick: false
            }).then(async (result) => {
                if (result.isConfirmed) {
                    if (!this.showErrorCall1) {
                        if (localStorage.getItem('hideIntroLogins') == null || localStorage.getItem('hideIntroLogins') != 'true') {
                            this.showPanelIntro(contentIntro);
                            await this.delay(200);
                            document.getElementById('topmodal')?.scrollIntoView({ behavior: "smooth" });
                        } else {
                            this.preparingcallAI('step1');
                        }
                    }
                } else if (result.isDenied) {
                    this.callAIForSummary('new');
                } else if (result.isDismissed) {
                    this.scrollTo();
                }
            });
            return;
        }
        
        if (!this.showErrorCall1) {
            if (localStorage.getItem('hideIntroLogins') == null || localStorage.getItem('hideIntroLogins') != 'true') {
                this.showPanelIntro(contentIntro);
                await this.delay(200);
                document.getElementById('topmodal')?.scrollIntoView({ behavior: "smooth" });
            } else {
                this.preparingcallAI('step1');
            }
        }
    }

    dismissDisclaimer() {
        this.terms2 = false;
        localStorage.setItem('hideIntroLogins', 'false');
        if (this.modalReference != undefined) {
            this.modalReference.close();
            this.modalReference = undefined;
        }
    }

    closePopup() {
        this.preparingcallAI('step1');
        if (this.modalReference != undefined) {
            this.modalReference.close();
            this.modalReference = undefined;
        }
    }

    // Embedded integrations (iframe) run unattended and are never interrupted.
    private confirmCountry(): Promise<boolean> {
        return this.countryContext.confirmBeforeSearch(this.hasIframeParams());
    }

    onCountryChanged() {
        this.lauchEvent('Country changed');
        this.callAI();
    }

    async preparingcallAI(step: string) {
        if (step != 'step4' && !(await this.confirmCountry())) {
            return;
        }
        this.callingAI = true;
        if (step == 'step4') {
            const cleanDifferentialText = this.differentialTextOriginal.trim();
            const cleanTranslatedText = this.differentialTextTranslated.trim();
            
            // Función auxiliar para concatenar textos con el separador adecuado
            const concatenateText = (baseText: string, newText: string) => {
                const baseTextTrimmed = baseText.trim();
                const separator = baseTextTrimmed.endsWith('.') ? ' ' : 
                                baseTextTrimmed.endsWith(',') ? ' ' : 
                                this.medicalTextOriginal.includes(this.optionSelected.value) ? ', ' : '. ';
                return `${baseTextTrimmed}${separator}${newText}`;
            };
    
            const nextCopy = concatenateText(this.copyMedicalText, cleanTranslatedText);
            const nextOriginal = concatenateText(this.medicalTextOriginal, cleanDifferentialText);
            const fitted = await this.fitDescription(nextCopy);
            if (fitted === null) {
                this.callingAI = false;
                this.differentialTextOriginal = '';
                this.differentialTextTranslated = '';
                return;
            }
            this.copyMedicalText = fitted;
            this.medicalTextOriginal = fitted === nextCopy ? nextOriginal : fitted;
            this.medicalTextEng = this.copyMedicalText;
        } else {
            this.medicalTextEng = this.medicalTextOriginal;
        }
        
        this.differentialTextOriginal = '';
        this.differentialTextTranslated = '';
        this.continuePreparingcallAI(step);
    }


    continuePreparingcallAI(step: string) {
        if (step == 'step4') {
            this.callAI();
        } else {
            Swal.fire({
                title: this.translate.instant("generics.Please wait"),
                showCancelButton: false,
                showConfirmButton: false,
                allowOutsideClick: false,
                allowEscapeKey: false
            }).then((result) => {

            });
            this.callAI();
        }

    }

    // Función para filtrar parámetros del objeto iframeParams - solo permite campos válidos
    private filterIframeParams(params: any): any {
        if (!params) return {};
        
        // Solo permitir estos campos específicos
        // id_paciente no se envía (17-12-2026): ninguna integración lo usa y es un dato del paciente
        const validFields = ['centro', 'ambito', 'especialidad', 'turno', 'servicio'];
        
        const filteredParams: any = {};
        
        // Solo incluir campos válidos
        validFields.forEach(field => {
            if (params[field] !== undefined && params[field] !== null && params[field] !== '') {
                filteredParams[field] = params[field];
            }
        });
        
        return filteredParams;
    }

    // advanced: el motivo y el origen cuando se pide el modo avanzado (ver offerAdvanced)
    async callAI(advanced: { reason: string; source: 'vote_down' | 'button' } | null = null) {
        Swal.close();
        if (!this.medicalTextEng?.trim() && !this.currentUploadId) {
            this.callingAI = false;
            this.loadMoreDiseases = false;
            this.forceDiagnosisNext = false;
            this.lauchEvent('Diagnose - no case');
            this.insightsService.trackException('Diagnose - no case');
            Swal.fire({
                icon: 'info',
                html: this.translate.instant("land.required"),
                showCancelButton: false,
                showConfirmButton: true,
                allowOutsideClick: false
            });
            return;
        }
        if (this.countCharacters(this.medicalTextEng || '') > UndiagnosedPageComponent.MAX_DESCRIPTION_CHARS) {
            this.callingAI = false;
            const fitted = await this.fitDescription(this.medicalTextEng);
            if (fitted === null) {
                return;
            }
            this.medicalTextOriginal = fitted;
            this.medicalTextEng = fitted;
            this.callingAI = true;
            Swal.close();
        }
        if(this.topRelatedConditions.length == 0){
            this.lauchEvent('diagnosis_started');
        }
        // Siempre usar WebSocket para mejorar la UX.
        const shouldUseWebSocket = true;
        // Si el WebSocket no abre ni al reintentar, el error que lo impidió: el diagnóstico
        // se pide entonces por HTTP (diagnoseDirect) en vez de mostrar el error
        let webSocketFailure: Error | null = null;

        if (shouldUseWebSocket) {
            // Botones desactivados mientras conecta. Desde el aviso de intención,
            // «cargar más», el seguimiento o al editar se llega aquí con
            // callingAI a false, y un segundo clic abría otra conexión encima.
            this.callingAI = true;
            try {
                await this.connectWebSocket();
            } catch (error) {
                if (error instanceof WebSocketConnectCancelled) {
                    // Otra petición más reciente sigue adelante, o ya no hay página
                    if (advanced) {
                        this.advancedUsedForCase = false;
                    }
                    return;
                }
                const connectionError = this.asConnectionError(error);
                if (this.canDiagnoseWithoutWebSocket(advanced, connectionError)) {
                    webSocketFailure = connectionError;
                } else {
                    console.error('Error connecting WebSocket:', error);
                    this.showError(this.translate.instant("generics.error try again"), error);
                    this.callingAI = false;
                    if (advanced) {
                        // No llegó a pedirse: se puede volver a intentar
                        this.advancedUsedForCase = false;
                    }
                    return;
                }
            }
        }

        const advancedNotice = advanced
          ? '<p><strong>' + this.translate.instant('diagnosis.advanced.loading') + '</strong></p>'
          : '';
        const htmlContent = advancedNotice + '<p>' + this.translate.instant("land.swal") + '</p>' +
          '<p>' + this.translate.instant("land.swal2") + '</p>' + 
          '<p>' + this.translate.instant("land.swal3") + '</p>' + 
          `<div id="websocket-progress" style="margin: 18px 0 10px 0; padding: 12px 18px; background: rgba(30,34,40,0.95); border-radius: 14px; box-shadow: 0 2px 12px rgba(0,0,0,0.18); border: 1px solid #23272f;">
            <div id="progress-message" style="margin-bottom: 8px; font-weight: 500; color: #e0e0e0; font-size: 15px; letter-spacing: 0.01em; font-family: 'Inter', 'Segoe UI', Arial, sans-serif;">${this.getProgressMessage('ai_processing')}</div>
            <div style="width: 100%; height: 18px; background: #23272f; border-radius: 9px; overflow: hidden; border: 1px solid #353b45;">
              <div id="progress-bar" style="width: 5%; height: 100%; background: linear-gradient(90deg, #43e97b 0%, #38f9d7 100%); transition: width 0.5s cubic-bezier(.4,2.3,.3,1); border-radius: 9px; min-width: 10px; box-shadow: 0 1px 6px #43e97b44;"></div>
            </div>
            <div style="margin-top: 6px; font-size: 12px; color: #b0b6bb; text-align: right; font-family: 'Inter', 'Segoe UI', Arial, sans-serif;">
              <span id="progress-percentage">5%</span>
            </div>
          </div>`;

        Swal.fire({
            html: htmlContent,
            showCancelButton: true,
            showConfirmButton: false,
            cancelButtonText: this.translate.instant("generics.Cancel"),
            allowOutsideClick: false,
            allowEscapeKey: false,
            customClass: {
                popup: 'dxgpt-modal-loading'
            }
        }).then((event) => {
            if (event.dismiss == Swal.DismissReason.cancel) {
                this.callingAI = false;
                this.subscription.unsubscribe();
                this.subscription = new Subscription();
                if (this.webSocket) {
                    this.webSocket.close();
                    this.webSocket = null;
                }
            }
        });

        // Inicializar progreso para WebSocket
        this.serverProgressReceived = false;
        // Cada pasada empieza con la barra a cero y sin avance simulado
        this.stopProgressCreep();
        this.progressShown = 0;
        setTimeout(() => {
            if (!this.serverProgressReceived) {
                this.updateWebSocketProgress(0, 'Conectando...', 'connection');
            }
        }, 100);

        this.callingAI = true;
        
        // Validar y sanitizar lang para evitar enviar "undefined" como cadena
        let langValue = this.lang;
        if (!langValue || langValue === 'undefined' || langValue === 'null' || typeof langValue !== 'string' || langValue.length < 2) {
            langValue = 'en'; // Fallback seguro
            console.warn('Invalid lang value detected, using fallback "en":', this.lang);
        }
        
        var value = { 
            description: this.medicalTextEng, 
            diseases_list: '', 
            myuuid: this.myuuid, 
            lang: langValue, 
            timezone: this.timezone, 
            countryName: this.countryContext.englishName,
            countryCode: this.countryContext.code,
            // Filtrar parámetros - solo permite campos válidos
            iframeParams: this.filterIframeParams(this.iframeParams),
            uploadId: this.currentUploadId || undefined,
            forceDiagnosis: this.forceDiagnosisNext === true,
            // diseaseListEn ya va en inglés (diagnosis_en): el servidor no la traduce
            diseases_list_en: true,
            ...(advanced ? { advanced: true, advancedReason: advanced.reason, advancedSource: advanced.source } : {})
        };
        this.forceDiagnosisNext = false;
        // El análisis en profundidad cuenta como usado cuando la petición sale de verdad;
        // una descripción nueva (o cambiada) lo vuelve a permitir
        if (advanced) {
            this.advancedUsedForCase = true;
        } else if (!this.loadMoreDiseases) {
            this.advancedUsedForCase = false;
        }
        this.pendingAdvanced = advanced;

        if (this.loadMoreDiseases) {
            value.diseases_list = this.diseaseListText;
        }

        if (webSocketFailure) {
            this.diagnoseDirect(value, webSocketFailure);
            return;
        }

        this.apiDx29ServerService.diagnose(value).subscribe(
            (res: any) => this.handledDiagnoseResponse(res, value),
            (err: any) => this.handleAiError(err)
        );
    }

    // Plan B cuando el WebSocket no abre ni al reintentar (en noviembre de 2026, ~4 diagnósticos
    // perdidos al día, 10 de cada 12 con HTTP funcionando: el negotiate respondía y fallaba el wss).
    // El análisis en profundidad y las imágenes siguen necesitando el WebSocket (el servidor no
    // los hace síncronos). Si lo que falló fue el propio negotiate, el HTTP tampoco funciona: un
    // 403 es el desafío de Cloudflare y un 0 es que no hay red (del 20 al 24 de noviembre, los
    // 4 planes B tras un negotiate a 0 fallaron, dos tras quedarse colgados 1–2 minutos).
    private canDiagnoseWithoutWebSocket(advanced: unknown, error: Error): boolean {
        if (advanced || this.currentUploadId) {
            return false;
        }
        return !(error.message || '').includes('negotiate');
    }

    // Pide el diagnóstico con response_mode 'direct': el servidor responde por HTTP con el resultado
    // entero, el mismo que mandaría por WebSocket. No hay progreso real (la barra avanza simulada).
    // Static Web Apps corta a los 45 s; los diagnósticos síncronos tardan 16,5 s de mediana y 32 s
    // en el p99 (13–20 nov 2026). Cancelar en el aviso de carga corta la petición, y si a los
    // DIRECT_DIAGNOSE_TIMEOUT_MS no ha llegado nada, la conexión está colgada: se da el error.
    private static readonly DIRECT_DIAGNOSE_TIMEOUT_MS = 50000;

    private diagnoseDirect(value: any, webSocketFailure: Error): void {
        const startedAt = Date.now();
        const track = (outcome: string) => {
            this.insightsService.trackEvent('DiagnoseDirectFallback', {
                myuuid: this.myuuid,
                outcome,
                ms: Date.now() - startedAt,
                webSocketError: webSocketFailure.message
            });
        };
        // La barra no espera mensajes del servidor: sin esto, «Conectando…» la devolvería a 0
        this.serverProgressReceived = true;
        this.updateWebSocketProgress(30, '', 'ai_processing');
        this.subscription.add(
            this.apiDx29ServerService.diagnose({ ...value, response_mode: 'direct' }).pipe(
                timeout(UndiagnosedPageComponent.DIRECT_DIAGNOSE_TIMEOUT_MS)
            ).subscribe(
                (res: any) => {
                    this.stopProgressCreep();
                    track(String(res?.result || 'no_result'));
                    if (res?.result === 'success') {
                        // Como al recibir el resultado por WebSocket
                        Swal.close();
                    }
                    this.handledDiagnoseResponse(res, value);
                },
                (err: any) => {
                    this.stopProgressCreep();
                    track(err?.name === 'TimeoutError' ? 'timeout' : 'http_' + (err?.status ?? 'error'));
                    this.handleAiError(err);
                }
            )
        );
    }

    handledDiagnoseResponse(res: any, value: any) {
       
        let msgError = this.translate.instant("generics.error try again");
        
        // Si está procesando via WebSocket (modelos largos)
        if (res.result === 'processing') {
            // No hacer nada - el resultado llegará via WebSocket
            //console.log('Processing via WebSocket. Waiting for results...');
            return;
        }

        if (res.result) {
            switch (res.result) {
                case 'blocked':
                    msgError = this.translate.instant("land.errorLocation");
                    this.showError(msgError, null);
                    this.callingAI = false;
                    break;
                case 'error':
                    msgError = this.translate.instant("generics.error try again");
                    msgError = msgError + '<br><br>' + this.translate.instant("generics.error edit patient description");
                    this.showError(msgError, null);
                    this.callingAI = false;
                    break;
                case 'unsupported_language':
                    if(this.medicalTextEng.length > 100){
                        msgError = this.translate.instant("generics.unsupported language");
                    }else{
                        msgError = this.translate.instant("generics.minDescriptionLength");
                    }
                    
                    this.showError(msgError, null);
                    this.callingAI = false;
                    break;
                case 'translation error':
                    msgError = this.translate.instant("generics.Translation error");
                    this.showError(msgError, null);
                    this.callingAI = false;
                    break;
                case 'error ai':
                    msgError = this.translate.instant("generics.sorry cant anwser1");
                    this.showError(msgError, null);
                    this.callingAI = false;
                    break;
                case 'error max tokens':
                    this.lauchEvent("error max tokens: "+this.medicalTextOriginal.length);
                    msgError = this.translate.instant("generics.sorry cant anwser3");
                    this.showError(msgError, null);
                    this.callingAI = false;
                    break;
                case 'success':
                    this.processAiSuccess(res, value);
                    break;
                case 'advanced_unavailable':
                    // El servidor no lo permite en esta petición: los resultados anteriores siguen en pantalla
                    this.lauchEvent('Advanced unavailable - ' + String(res.code || '').replace('ADVANCED_', '').toLowerCase());
                    this.pendingAdvanced = null;
                    this.showInfoModal(this.translate.instant('diagnosis.advanced.errorUnavailable'));
                    this.callingAI = false;
                    break;
                default:
                    this.showError(this.translate.instant("generics.error try again"), null);
                    this.callingAI = false;
            }
        } else {
            msgError = this.translate.instant("generics.error try again");
            this.showError(msgError, null);
            this.callingAI = false;
        }
    }

    private getSafeCorrelationId(value: unknown): string {
        return typeof value === 'string' &&
            /^[A-Za-z0-9._:-]{1,128}$/.test(value)
            ? value
            : '';
    }

    private fileRejectionMessageKey(body: any): string | undefined {
        const details: any[] = Array.isArray(body?.details) ? body.details : [];
        const rejection = details.find(
            (detail) => UndiagnosedPageComponent.FILE_REJECTION_MESSAGE_KEYS[detail?.code]
        );
        return rejection
            ? UndiagnosedPageComponent.FILE_REJECTION_MESSAGE_KEYS[rejection.code]
            : undefined;
    }

    handleAiError(err: any) {
        let msgError = '';
        if (this.pendingAdvanced) {
            // La petición no llegó a procesarse: se puede volver a intentar
            this.advancedUsedForCase = false;
            this.pendingAdvanced = null;
        }

        // Si el error es un objeto con la propiedad result
        if (err.result === 'translation error') {
            msgError = this.translate.instant('generics.Translation error');
        }
        // Si el error tiene la estructura error.error
        else if (err.error) {
            const rejectionKey = this.fileRejectionMessageKey(err.error);
            if (err.error.code === 'INVALID_UPLOAD_REFERENCE') {
                this.resetExpiredUpload();
                msgError = this.translate.instant('generics.imageAssetExpired');
            } else if (rejectionKey) {
                msgError = this.translate.instant(rejectionKey);
            } else if (err.error.error && err.error.error.code === 'content_filter') {
                msgError = this.translate.instant('generics.sorry cant anwser1');
            } else if (err.error.message) {
                switch(err.error.message) {
                    case 'Invalid request format or content':
                        msgError = this.translate.instant('generics.Invalid request format or content');
                        break;
                    case 'Translation error':
                        msgError = this.translate.instant('generics.Translation error');
                        break;
                    default:
                        msgError = this.translate.instant('generics.error try again');
                }
            }
        }
        
        // Si no se ha establecido ningún mensaje de error específico
        if (!msgError) {
            msgError = this.translate.instant('generics.error try again');
        }
        const correlationId = this.getSafeCorrelationId(
            err?.error?.correlationId ||
            err?.correlationId ||
            this.lastMultimodalCorrelationId
        );
        if (correlationId) {
            msgError += `<br><small>ID: ${correlationId}</small>`;
        }
        this.lastMultimodalCorrelationId = '';
    
        this.showError(msgError, err);
        this.callingAI = false;
    }

    showError(message: string, err: any) {
        this.showInfoModal(message);
        if(err!=null){
            this.insightsService.trackException(err);
        }else{
            this.insightsService.trackException(message);
        }
    }

    // Lo que el usuario tiene que corregir en el formulario no es un fallo de la
    // app. Como excepción era más de la mitad de las excepciones de navegador.
    private showValidationError(message: string, reason: string) {
        this.showInfoModal(message);
        this.insightsService.trackEvent('FormValidationShown', { reason });
    }

    private showInfoModal(message: string) {
        Swal.close();
        Swal.fire({
            icon: 'info',
            html: message,
            showCancelButton: false,
            showConfirmButton: true,
            allowOutsideClick: false
        });
        this.callingAI = false;
    }

    showSuccess(message: string) {
        Swal.fire({
            icon: 'success',
            html: message,
            showCancelButton: false,
            showConfirmButton: false,
            allowOutsideClick: false
        })
        setTimeout(function () {
            Swal.close();
        }, 2000);
    }

    processAiSuccess(data: any, value: any) {
        this.inferredProfile = data?.inferredProfile || data?.data?.inferredProfile || null;
        if(data.data){
            if(data.data.length > 0){
                this.copyMedicalText = this.medicalTextEng;
                this.dataAnonymize(data.anonymization);//parseChoices0
                this.detectedLang = data.detectedLang;
                this.showEnglishName = data.showEnglishName === true;
                let parseChoices0 = data.data;
                if (!this.loadMoreDiseases) {
                    this.diseaseListEn = [];
                    // «Cargar más» sigue con el modelo normal y no cambia esta marca
                    this.resultsAreAdvanced = data.advanced === true;
                }
                if (data.advanced === true) {
                    this.lauchEvent('Advanced finished');
                }
                this.pendingAdvanced = null;
                this.setDiseaseListEn(parseChoices0);
                this.continuecallAI(parseChoices0);
            }else{
                if (this.pendingAdvanced) {
                    // Sin lista del análisis en profundidad: los resultados anteriores siguen
                    // en pantalla y se puede volver a intentar
                    this.lauchEvent('Advanced empty result');
                    this.pendingAdvanced = null;
                    this.advancedUsedForCase = false;
                    this.callingAI = false;
                    this.showInfoModal(this.translate.instant('diagnosis.advanced.errorUnavailable'));
                    return;
                }
                if(data.suggestedPage === 'questions'){
                    this.showWrongPageRedirect('questions');
                    this.lauchEvent("Redirect to medical questions");
                }else if(data.medicalAnswer){
                    this.callingAI = false;
                    this.showMedicalInfoModal(data);
                    this.lauchEvent("Medical Info Modal");
                }else if(data.intentAction === 'go'){
                    // El servidor decidió diagnosticar pero no devolvió diagnósticos (la respuesta de la
                    // IA no se pudo generar o interpretar). No es falta de contexto: se muestra un error.
                    this.lauchEvent('Diagnosis empty result');
                    this.showError(
                        this.translate.instant("generics.error try again") + '<br><br>' +
                        this.translate.instant("generics.error edit patient description"),
                        null
                    );
                    this.callingAI = false;
                }else if(data.intentAction === 'enrich'){
                    this.showIntentEnrichment(data.intentReason);
                }else{
                    this.showIntentEnrichment(data.intentReason || 'insufficient_patient_context');
                }
            }
        }
    }

    private dismissLoadingSwal(): void {
        Swal.close();
        document.querySelector('.swal2-container')?.remove();
        document.body.classList.remove('swal2-shown', 'swal2-height-auto');
    }

    private async showIntentEnrichment(reason: string): Promise<void> {
        this.callingAI = false;
        this.dismissLoadingSwal();
        this.lauchEvent(`Intent enrichment - ${reason || 'unknown'}`);
        if (this.hasDiagnosticImages) {
            // Permite saber cuántos avisos del filtro aparecen con imágenes adjuntas.
            this.lauchEvent('Intent gate - with images');
        }

        const choice = await this.intentEnrichmentService.chooseNextStep(
            reason,
            this.hasDiagnosticImages
        );
        await this.applyIntentChoice(choice, reason);
    }

    showMedicalInfoModal(content: any) {
        Swal.close();
        const modalRef = this.modalService.open(MedicalInfoModalComponent, {
            size: 'lg',
            backdrop: 'static',
            keyboard: false,
            centered: true,
            ariaLabelledBy: 'medical-answer-title',
            windowClass: 'medical-info-modal'
        });
        modalRef.componentInstance.content = content.medicalAnswer;
        modalRef.componentInstance.sonarData = content.sonarData;
        modalRef.componentInstance.title = content.question;
        modalRef.componentInstance.model = this.model;
        modalRef.componentInstance.selectedFiles = this.selectedFiles;
        modalRef.componentInstance.detectedLang = content.detectedLang;
    }

    private consumePendingInput(): boolean {
        if (!isPlatformBrowser(this.platformId)) {
            return false;
        }
        const pending = sessionStorage.getItem('dxgpt.pendingPageInput');
        if (!pending) {
            return false;
        }
        sessionStorage.removeItem('dxgpt.pendingPageInput');
        this.medicalTextOriginal = pending;
        return true;
    }

    showWrongPageRedirect(target: 'questions' | 'home'): void {
        this.callingAI = false;
        const text = this.medicalTextOriginal;
        this.dismissLoadingSwal();
        if (target === 'questions') {
            this.intentEnrichmentService.chooseExplainRedirect(this.hasDiagnosticImages).then((choice) => {
                this.applyIntentChoice(choice, 'explain');
            });
            return;
        }

        const msgKey = 'beta.redirect_to_diagnosis';
        const btnKey = 'beta.redirect_confirm';
        Swal.fire({
            icon: 'info',
            html: this.translate.instant(msgKey),
            showCancelButton: true,
            confirmButtonText: this.translate.instant(btnKey),
            cancelButtonText: this.translate.instant('generics.Cancel'),
            allowOutsideClick: false
        }).then((result) => {
            if (result.isConfirmed) {
                this.goToRedirectPage('home', text);
            }
        });
    }

    // Nombres de evento de GA4 limitados a 40 caracteres: se usan códigos cortos.
    private shortIntentReason(reason: string): string {
        switch (reason) {
            case 'insufficient_patient_context': return 'insuff';
            case 'missing_patient_data': return 'missing';
            case 'non_medical': return 'nonmed';
            case 'explain': return 'explain';
            default: return 'other';
        }
    }

    private async applyIntentChoice(choice: string | null, reason: string): Promise<void> {
        this.lauchEvent(`Intent choice - ${choice ?? 'dismissed'} - ${this.shortIntentReason(reason)}`);
        if (choice === 'ask') {
            this.goToRedirectPage('questions', this.medicalTextOriginal, true);
            return;
        }

        if (choice === 'questions') {
            this.followUpQuestions = [];
            this.followUpAnswers = {};
            this.processingFollowUpAnswers = false;
            this.medicalTextEng = this.medicalTextOriginal;
            await this.handleERResponse(this.contentFollowUpQuestions);
            return;
        }

        if (choice === 'continue') {
            this.forceDiagnosisNext = true;
            this.lauchEvent(`Intent continue - ${reason || 'unknown'}`);
            await this.callAI();
            return;
        }

        if (choice === 'upload') {
            this.mainFileInput?.nativeElement.click();
            return;
        }

        if (choice === 'edit') {
            setTimeout(() => {
                this.mainTextArea?.nativeElement.focus();
                this.resizeTextArea();
            });
        }
    }

    // autoSubmit solo se usa al elegir "responder esta pregunta": Preguntas médicas
    // lanza la consulta al llegar (pasando por su aviso legal y sus límites de longitud).
    private goToRedirectPage(target: 'questions' | 'home', text: string, autoSubmit = false): void {
        if (isPlatformBrowser(this.platformId) && text) {
            sessionStorage.setItem('dxgpt.pendingPageInput', text);
            // Preguntas médicas exige 15 caracteres; si el texto es más corto solo se precarga.
            if (autoSubmit && target === 'questions' && text.trim().length >= 15) {
                sessionStorage.setItem('dxgpt.pendingPageAutoSubmit', '1');
            }
        }
        this.router.navigate([target === 'questions' ? '/beta' : '/']);
    }

    includesElement(array: any[], string: string) {
        const lowerCaseString = string.toLowerCase();
        return array.some((element: any) => lowerCaseString.includes(element.toLowerCase()));
    }

    createTranslationRequests(diseases: any[]) {
        const requests: { Text: string }[] = [];
        diseases.forEach((disease: any) => {
            requests.push({ "Text": disease.diagnosis });
            requests.push({ "Text": disease.description });
            requests.push({ "Text": disease.symptoms_in_common.join('; ') });
            requests.push({ "Text": disease.symptoms_not_in_common.join('; ') });
        });
        return requests;
    }

    async continuecallAI(parseChoices0: any[]) {
        let parseChoices = parseChoices0;

        if (!this.loadMoreDiseases) {
             if(this.topRelatedConditions.length == 0){
                this.lauchEvent('diagnosis_finished');
            }
         if(environment.tenantId == 'dxgpt-prod' || environment.tenantId == 'dxeugpt-prod'){
             // Paid: conversión web directa al terminar el diagnóstico.
            if (typeof gtag === 'function') {
                // Desactivada el 20/08/2026, se conserva como referencia:
                // acción histórica no asociada a las campañas actuales.
                // gtag('event', 'conversion', {
                //     'send_to': 'AW-16829919003/877dCLbc_IwaEJvekNk-'
                // });
                gtag('event', 'conversion', {'send_to': 'AW-16829919003/czFeCKKStLAcEJvekNk-'});
            }
         }
         this.topRelatedConditions = [];
        }

        const appendedFromLoadMore = this.loadMoreDiseases;
        const indexDisease = this.topRelatedConditions.length;
        const isEu = this.isEuMode();
        parseChoices.forEach((disease: any, i: number) => {
            const sponsor = this.sponsors.find(s => this.includesElement(s.synonyms, disease.diagnosis));
            const matchingSymptoms = disease.symptoms_in_common.length > 0 ? disease.symptoms_in_common.join(', ') : this.translate.instant("diagnosis.None");
            const nonMatchingSymptoms = disease.symptoms_not_in_common.length > 0 ? disease.symptoms_not_in_common.join(', ') : this.translate.instant("diagnosis.None");
            // En modo EU, no mostrar numeración y usar textos diferentes
            const diseaseTitle = isEu ? `${disease.diagnosis}:` : `${indexDisease + i + 1}. ${disease.diagnosis}:`;
            const matchingLabel = isEu ? this.translate.instant("diagnosis.Matching symptomsEu") : this.translate.instant("diagnosis.Matching symptoms");
            const nonMatchingLabel = isEu ? this.translate.instant("diagnosis.Non-matching symptomsEu") : this.translate.instant("diagnosis.Non-matching symptoms");
            const content = `
                <strong>${diseaseTitle}</strong> ${disease.description}
                <br> <em class="fa fa-check success me-1"></em>${matchingLabel}: ${matchingSymptoms}
                <br> <em class="fa fa-times danger me-1"></em>${nonMatchingLabel}: ${nonMatchingSymptoms}
            `;
            // diagnosis_en es el nombre original en inglés (llega si la respuesta se tradujo): se usa
            // para pedir más información en inglés y se muestra solo si el servidor lo indica
            // advanced: la tarjeta viene del modo avanzado (las de «cargar más» no)
            this.topRelatedConditions.push({ content, name: disease.diagnosis, nameEn: disease.diagnosis_en || '', showNameEn: this.showEnglishName, url: sponsor?.url || '', description: disease.description, matchingSymptoms: matchingSymptoms, nonMatchingSymptoms: nonMatchingSymptoms, advanced: this.resultsAreAdvanced && !appendedFromLoadMore });
        });

        this.loadMoreDiseases = false;
        if (this.currentStep == 1) {
            this.currentStep = 2;
            history.pushState({ step: 2 }, 'DxGPT');
        }
        // Notificar que hay diagnósticos activos
        this.eventsService.broadcast('hasDiagnostics', true);
        this.callingAI = false;
        Swal.close();
        this.announceResults(parseChoices.length, !appendedFromLoadMore);
        //window.scrollTo(0, 0);
        
        this.lauchEvent("Search Disease");
        // Los eventos con centro, ámbito o especialidad en el nombre van solo a App Insights
        if(this.hasIframeParams()){
            if(this.iframeParams.centro){
                this.lauchEvent("Search centro: " + this.iframeParams.centro, null);
            }
            if(this.iframeParams.ambito){
                this.lauchEvent("Search ambito: " + this.iframeParams.ambito, null);
            }
            if(this.iframeParams.especialidad){
                this.lauchEvent("Search especialidad: " + this.iframeParams.especialidad, null);
            }
            if(this.iframeParams.medicalText){
                this.lauchEvent("Search medicalText: [present]");
            }
        } else {
            //console.log('iframeParams vacío o sin propiedades');
        }
        if(this.selectedFiles.length > 0){
            this.lauchEvent("Multimodal" + this.selectedFiles.length);
        }
        await this.delay(200);
        if (appendedFromLoadMore) {
            this.scrollToFirstNewDisease(indexDisease);
        } else {
            this.scrollTo();
        }
    }

    setDiseaseListEn(text: any[]) {
        // Solo se descartan nombres vacíos. El filtro antiguo `length > 3` venía de cuando el modelo
        // devolvía texto libre partido por "$" y había que tirar fragmentos basura; con JSON
        // estructurado solo excluía diagnósticos legítimos cortos (MS, SLE, IBS...), que además
        // desalineaban esta lista respecto a topRelatedConditions y "cargar más" los volvía a sugerir.
        // Con el nombre original en inglés si la respuesta se tradujo (diagnosis_en): así el
        // servidor no tiene que volver a traducir la lista al pedir más diagnósticos
        text.forEach((item: any) => {
            if (typeof item.diagnosis === 'string' && item.diagnosis.trim()) {
                const english = typeof item.diagnosis_en === 'string' && item.diagnosis_en.trim();
                this.diseaseListEn.push(english ? item.diagnosis_en : item.diagnosis);
            }
        });
    }

    loadMore() {
        var diseases = this.diseaseListEn.map((disease: string) => '+' + disease).join(', ');
        this.diseaseListText = diseases;
        this.loadMoreDiseases = true;
        this.callAI();
    }

    getDiseaseListTextLength(): number {
        if (this.diseaseListEn.length === 0) {
            return 0;
        }
        var diseases = this.diseaseListEn.map((disease: string) => '+' + disease).join(', ');
        return diseases.length;
    }

    async scrollTo() {
        await this.delay(400);
        document.getElementById('initsteps')?.scrollIntoView({ behavior: "smooth" });
    }

    async scrollToFirstNewDisease(index: number) {
        await this.delay(200);
        const firstNew = document.getElementById('disease-card-' + index);
        if (firstNew) {
            firstNew.scrollIntoView({ behavior: 'smooth', block: 'start' });
        }
    }

    cancelCallQuestion() {
        this.symptomsDifferencial = [];
        this.answerAI = '';
        this.loadingAnswerAI = false;
        this.selectedQuestion = '';
        this.subscription.unsubscribe();
        this.subscription = new Subscription();
    }


    private getInfoOptionEvent(index: number): string {
        const events = [
            'Common Symptoms',
            'Detailed Information',
            'Diagnosis Test',
            'Differential Diagnosis',
            'Why Diagnosis',
            'Genetic Tests',
            'Compare Alternatives'
        ];
        return events[index] || '';
    }

    showQuestion(question: any) {
        this.symptomsDifferencial = [];
        this.answerAI = '';
        this.loadingAnswerAI = true;
        this.selectedQuestion = question.question;
        const questionType = question.questionType;
        // Se lee de topRelatedConditions: es la lista que pinta la UI y de la que sale el índice.
        // diseaseListEn es una segunda lista que solo coincide en posiciones mientras nada la filtre
        // (antes descartaba diagnósticos de ≤3 caracteres y el índice apuntaba a otra enfermedad).
        // El nombre original en inglés si la respuesta se tradujo: el prompt de información va en
        // inglés y así no depende de la traducción
        const selectedCondition = this.topRelatedConditions[this.selectedInfoDiseaseIndex];
        var selectedDiseaseEn = selectedCondition?.nameEn || selectedCondition?.name;
        /*let index2 = selectedDiseaseEn.indexOf('.');
        if (index2 != -1) {
            var temp = selectedDiseaseEn.split(".");
            selectedDiseaseEn = temp[1];
        }*/

        // Red de seguridad: sin enfermedad (índice fuera de rango) el servidor solo puede
        // responder 400, así que no se hace la llamada y queda un evento para medirlo.
        if (!selectedDiseaseEn) {
            this.loadingAnswerAI = false;
            this.lauchEvent('Info Disease - no disease selected');
            this.showError(this.translate.instant("generics.error try again"), null);
            return;
        }

        // Estas preguntas se responden sobre el caso: sin texto y sin imágenes subidas el servidor
        // solo puede responder 400. Pasa cuando el análisis ya no tiene su uploadId y el caso era solo
        // imágenes. Se avisa sin llamar y queda un evento (Analytics) y una excepción (Insights, con
        // mensaje fijo para que se agrupe) para medir cuántas veces ocurre.
        if (question.needsCase && !this.medicalTextEng?.trim() && !this.currentUploadId) {
            this.loadingAnswerAI = false;
            this.lauchEvent('Info Disease - no case');
            this.insightsService.trackException('Info Disease - no case');
            Swal.fire({
                icon: 'info',
                html: this.translate.instant("land.required"),
                showCancelButton: false,
                showConfirmButton: true,
                allowOutsideClick: false
            });
            return;
        }

        const infoOptionGaEvent = this.getInfoOptionEvent(questionType);
        let infoOptionEvent = infoOptionGaEvent;
        if(this.hasIframeParams()){
            if(this.iframeParams.centro){
                infoOptionEvent += " centro: " + this.iframeParams.centro;
            }
            if(this.iframeParams.ambito){
                infoOptionEvent += " ambito: " + this.iframeParams.ambito;
            }
            if(this.iframeParams.especialidad){
                infoOptionEvent += " especialidad: " + this.iframeParams.especialidad;
            }
            if(this.iframeParams.medicalText){
                infoOptionEvent += " medicalText: [present]";
            }
        }
        this.lauchEvent(infoOptionEvent, infoOptionGaEvent);

        var value = {
            questionType,
            disease: selectedDiseaseEn,
            medicalDescription: this.medicalTextEng,
            myuuid: this.myuuid,
            timezone: this.timezone,
            detectedLang: this.detectedLang,
            uploadId: this.currentUploadId || undefined
        };
        this.subscription.add(this.apiDx29ServerService.callInfoDisease(value)
            .subscribe((res: any) => {
                if (res.result === 'success') {
                    if (res.data.type === 'differential') {
                      this.symptomsDifferencial = res.data.symptoms;
                    } else {
                      this.answerAI = stripRemoteMedia(res.data.content);
                    }
                    this.loadingAnswerAI = false;
                    this.lauchEvent("Info Disease");
                    // Con centro, ámbito o especialidad en el nombre: solo App Insights
                    if(this.hasIframeParams()){
                        if(this.iframeParams.centro){
                            this.lauchEvent("Info centro: " + this.iframeParams.centro, null);
                        }
                        if(this.iframeParams.ambito){
                            this.lauchEvent("Info ambito: " + this.iframeParams.ambito, null);
                        }
                        if(this.iframeParams.especialidad){
                            this.lauchEvent("Info especialidad: " + this.iframeParams.especialidad, null);
                        }
                        if(this.iframeParams.medicalText){
                            this.lauchEvent("Info medicalText: [present]");
                        }
                    }
                  } else {
                    // Manejar errores según el tipo
                    let msgError = this.translate.instant(
                      res.result === 'blocked' ? "land.errorLocation" :
                      res.result === 'error ai' ? "generics.sorry cant anwser1" :
                      "generics.error try again"
                    );
                    this.showError(msgError, null);
                    this.loadingAnswerAI = false;
                }

            }, (err) => {
                console.log(err);
                let msgError = '';
                if (err?.error?.code === 'INVALID_UPLOAD_REFERENCE') {
                    this.resetExpiredUpload();
                    msgError = this.translate.instant('generics.imageAssetExpired');
                } else if(err && err.error && err.error.message){
                    switch(err.error.message) {
                        case 'Invalid question type':
                            msgError = this.translate.instant("generics.errorQuestionType");
                            break;
                        case 'Invalid request format or content':
                            msgError = this.translate.instant("generics.Invalid request format or content");
                            break;
                        default:
                            msgError = this.translate.instant("generics.error try again");
                    }
                }else{
                    msgError = this.translate.instant("generics.error try again");
                }
                this.showError(msgError, err);
                this.loadingAnswerAI = false;
            }));

    }

    recalculateDifferencial() {
        var newSymptoms = this.symptomsDifferencial
          .filter((symptom: any) => symptom.checked)
          .map((symptom: any) => symptom.name)
          .join(', ');
          newSymptoms = newSymptoms.trim().replace(/(,| )+$/, '');
        if (newSymptoms !== '') {
          this.lauchEvent("Recalculate Differencial");
          this.optionSelected = this.options;
          this.closeDiseaseUndiagnosed();
          this.differentialTextOriginal = newSymptoms;
          this.verifCallDifferential();
        } else {
          this.showValidationError(
              this.translate.instant("land.Select at least one symptom"),
              'no_symptoms_selected'
          );
        }
      }

    verifCallDifferential() {
        this.showErrorCall2 = false;
        if (this.callingAI || this.differentialTextOriginal.length == 0) {
            this.showErrorCall2 = true;
            let msgError = this.translate.instant("land.required");
            this.showValidationError(
                msgError,
                this.callingAI ? 'request_in_progress' : 'no_symptoms_selected'
            );
        }
        if (!this.showErrorCall2) {
            this.callAIDifferential();
        }
    }

    callAIDifferential() {
        if (this.differentialTextOriginal.length > 0) {
            Swal.fire({
                title: this.translate.instant("generics.Please wait"),
                showCancelButton: false,
                showConfirmButton: false,
                allowOutsideClick: false,
                allowEscapeKey: false
            }).then((result) => {

            });
            this.differentialTextTranslated = this.differentialTextOriginal;
            
        }
        this.preparingcallAI('step4'); 
    }

    closeDiseaseUndiagnosed() {
        if (this.modalReference != undefined) {
            this.modalReference.close();
            this.modalReference = undefined;
        }
        this.selectedQuestion = '';
        this.answerAI = '';
        this.loadingAnswerAI = false;
        this.symptomsDifferencial = [];
    }

    showMoreInfoDiseasePopup(diseaseIndex: number, contentInfoDisease: any) {
        this.answerAI = '';
        this.symptomsDifferencial = [];
        this.selectedInfoDiseaseIndex = diseaseIndex;
        var nameEvent = 'Undiagnosed - Select Disease - ' + this.topRelatedConditions[this.selectedInfoDiseaseIndex].name;
        this.lauchEvent(nameEvent, 'Undiagnosed - Select Disease');
        let ngbModalOptions: NgbModalOptions = {
            keyboard: true,
            windowClass: 'ModalClass-lg',// xl, lg, sm
            ariaLabelledBy: 'disease-modal-title'
        };
        if (this.modalReference != undefined) {
            this.modalReference.close();
            this.modalReference = undefined;
        }
        this.modalReference = this.modalService.open(contentInfoDisease, ngbModalOptions);
        this.selectedDisease = this.topRelatedConditions[this.selectedInfoDiseaseIndex].name;
    }

    copyResults() {
        var finalReport = "";
        var infoDiseases = this.getPlainInfoDiseases2();
        if (infoDiseases != "") {
            // Dividir los diagnósticos en una lista y formatearlos
            const formattedDiseases = infoDiseases.split('\n').map((disease: string) => `- ${disease}`).join('\n');
            const titleKey = this.isEuMode() ? 'diagnosis.Proposed diagnosesEu' : 'diagnosis.Proposed diagnoses';
            finalReport = this.translate.instant(titleKey) + ":\n" + formattedDiseases;
        }
        this.clipboard.copy(finalReport);
        let msgSuccess = this.translate.instant("land.Results copied to the clipboard");
        this.showSuccess(msgSuccess);
        this.lauchEvent("Copy results");
        this.donatePromptService.request('copy');
    }

    // Nueva funcionalidad para crear permalink
    creatingPermalink: boolean = false;

    async createPermalink() {
        if (this.topRelatedConditions.length === 0) {
            return;
        }

        try {
            this.creatingPermalink = true;
            
            // El servidor anonimiza el texto antes de guardarlo y pone la fecha.
            // timezone elige la región del anonimizador, como en /diagnose.
            // anonymized: el texto ya va enmascarado; el permalink lo avisa. Se exige que
            // queden asteriscos por si el texto se reescribió sin empezar un paciente nuevo.
            const permalinkData = {
                medicalDescription: this.medicalTextOriginal,
                anonymized: this.caseTextMasked && (this.medicalTextOriginal || '').includes('*'),
                diagnoses: this.topRelatedConditions.slice(0, 10), // Limitar a top 10
                lang: this.lang,
                timezone: this.timezone,
                myuuid: this.myuuid
            };

            // Llama al backend para crear el permalink
            this.apiDx29ServerService.createPermalink(permalinkData).subscribe(
                async (res: any) => {
                    const permalinkId = res.permalinkId || res.id; // según tu backend
                    const permalinkUrl = `${window.location.origin}/result/${permalinkId}`;
                    
                    // Intentar usar la API nativa de compartir si está disponible
                    if (navigator.share) {
                        try {
                            await navigator.share({
                                title: this.translate.instant('permalink.shareTitle'),
                                text: this.translate.instant('permalink.shareText'),
                                url: permalinkUrl
                            });
                            this.lauchEvent("Create permalink");
                            this.creatingPermalink = false;
                            this.donatePromptService.request('share');
                            return;
                        } catch (shareError: any) {
                            // Si el usuario cancela el share, no mostrar error
                            if (shareError.name === 'AbortError') {
                                this.creatingPermalink = false;
                                return;
                            }
                            // Si hay otro error, continuar con el modal
                        }
                    }
                    
                    // Si no hay navigator.share o falló, mostrar modal con el enlace
                    this.showPermalinkModal(permalinkUrl);
                    this.lauchEvent("Create permalink");
                    this.creatingPermalink = false;
                },
                (error) => {
                    this.handlePermalinkError();
                    this.creatingPermalink = false;
                }
            );
        } catch (error) {
            this.handlePermalinkError();
            this.creatingPermalink = false;
        }
    }

    private showPermalinkModal(permalinkUrl: string) {
        Swal.fire({
            title: this.translate.instant('permalink.Share results'),
            html: `
                <div style="text-align: left;">
                    <p style="color: #fff; font-weight: 600; margin-bottom: 0.5rem;">${this.translate.instant('permalink.Link created')}</p>
                    <div style="display: flex; gap: 0; border-radius: 10px; overflow: hidden; border: 1px solid rgba(255,255,255,0.15);">
                        <input type="text" id="permalinkInput" value="${permalinkUrl}" readonly
                            style="flex: 1; padding: 0.6rem 0.85rem; border: none; background: rgba(255,255,255,0.08); color: #fff; font-size: 0.95rem; outline: none;">
                        <button type="button" id="copyPermalinkBtn"
                            style="padding: 0.6rem 0.85rem; border: none; background: rgba(255,255,255,0.12); color: rgba(255,255,255,0.7); cursor: pointer; transition: background 0.2s, color 0.2s;"
                            onmouseover="this.style.background='rgba(255,255,255,0.22)';this.style.color='#fff'"
                            onmouseout="this.style.background='rgba(255,255,255,0.12)';this.style.color='rgba(255,255,255,0.7)'">
                            <i class="fa fa-copy"></i>
                        </button>
                    </div>
                    <p style="font-size: 0.88rem; color: rgba(255,255,255,0.5); margin-top: 0.6rem;">${this.translate.instant('permalink.Copy and share')}</p>
                </div>
            `,
            icon: 'success',
            confirmButtonText: this.translate.instant('generics.Close'),
            showCancelButton: false,
            allowOutsideClick: true,
            // El aviso de donación espera a que se cierre este modal
            didClose: () => this.donatePromptService.request('share'),
            didOpen: () => {
                const copyBtn = document.getElementById('copyPermalinkBtn');
                const input = document.getElementById('permalinkInput') as HTMLInputElement;
                
                if (copyBtn && input) {
                    copyBtn.addEventListener('click', async () => {
                        try {
                            input.select();
                            await this.clipboard.copy(permalinkUrl);
                            
                            const originalHtml = copyBtn.innerHTML;
                            copyBtn.innerHTML = '<i class="fa fa-check"></i>';
                            copyBtn.style.background = 'rgba(34,197,94,0.25)';
                            copyBtn.style.color = '#4ade80';
                            
                            const successMsg = this.translate.instant('land.Results copied to the clipboard');
                            Swal.fire({
                                icon: 'success',
                                title: successMsg,
                                timer: 2000,
                                showConfirmButton: false,
                                toast: true,
                                position: 'top-end'
                            });
                            
                            setTimeout(() => {
                                copyBtn.innerHTML = originalHtml;
                                copyBtn.style.background = 'rgba(255,255,255,0.12)';
                                copyBtn.style.color = 'rgba(255,255,255,0.7)';
                            }, 2000);
                        } catch (error) {
                            console.error('Error copying to clipboard:', error);
                        }
                    });
                    
                    // Seleccionar el texto al hacer click en el input
                    input.addEventListener('click', () => {
                        input.select();
                    });
                }
            }
        });
    }

    private handlePermalinkError() {
        let msgError = this.translate.instant("permalink.Error creating permalink");
        this.showError(msgError, null);
        console.error('Error creating permalink');
    }

    /**
     * Muestra un modal con opciones de exportación y compartir
     */
    showExportOptions(contentExportOptions: any) {
        if (this.topRelatedConditions.length === 0) {
            return;
        }
        let ngbModalOptions: NgbModalOptions = {
            backdrop: 'static',
            keyboard: false,
            size: 'md',
            centered: true,
            ariaLabelledBy: 'export-title'
        };
        this.modalReference = this.modalService.open(contentExportOptions, ngbModalOptions);
    }

    /**
     * Cierra el modal de exportación
     */
    closeExportModal() {
        if (this.modalReference) {
            this.modalReference.close();
        }
    }

    /**
     * Ejecuta la acción de copiar resultados desde el modal
     */
    handleCopyFromModal() {
        var finalReport = "";
        var infoDiseases = this.getPlainInfoDiseases2();
        if (infoDiseases != "") {
            // Dividir los diagnósticos en una lista y formatearlos
            const formattedDiseases = infoDiseases.split('\n').map((disease: string) => `- ${disease}`).join('\n');
            const titleKey = this.isEuMode() ? 'diagnosis.Proposed diagnosesEu' : 'diagnosis.Proposed diagnoses';
            finalReport = this.translate.instant(titleKey) + ":\n" + formattedDiseases;
        }
        this.clipboard.copy(finalReport);
        this.closeExportModal();
        
        // Mostrar mensaje de éxito con toast
        const msgSuccess = this.translate.instant("land.Results copied to the clipboard");
        Swal.fire({
            icon: 'success',
            title: msgSuccess,
            timer: 3000,
            showConfirmButton: false,
            toast: true,
            position: 'top-end'
        });
        this.lauchEvent("Copy results");
        this.donatePromptService.request('copy');
    }

    /**
     * Ejecuta la acción de descargar resultados desde el modal
     */
    handleDownloadFromModal() {
        if (!this.callingAnonymize && !this.generatingPDF) {
            this.closeExportModal();
            this.downloadResults();
        }
    }

    /**
     * Ejecuta la acción de compartir resultados desde el modal
     */
    handleShareFromModal() {
        if (!this.creatingPermalink) {
            this.closeExportModal();
            this.createPermalink();
        }
    }

    /**
     * Envía eventos de analytics cuando se reciben parámetros
     */
    private trackParametersReceived(params: IframeParams): void {
        try {
            // Usar el nuevo servicio de analytics unificado
            this.analyticsService.trackIframeParameters({
                ...params,
                isInIframe: this.isInIframe
            });

            // Mantener logs internos para compatibilidad (los que llevan el centro, ámbito o
            // especialidad en el nombre van solo a App Insights)
            this.lauchEvent("Parameters received");
            if (params.centro) this.lauchEvent("Center: " + params.centro, null);
            if (params.ambito) this.lauchEvent("Ambito: " + params.ambito, null);
            if (params.especialidad) this.lauchEvent("Esp.: " + params.especialidad, null);
            if (params.ambito || params.especialidad || params.centro) {
                const medicalData = {
                    ambito: params.ambito || '',
                    especialidad: params.especialidad || '',
                    centro: params.centro || ''
                };
                this.lauchEvent("All par: " + JSON.stringify(medicalData), null);
            }
    
            if (this.isInIframe) this.lauchEvent("Iframe execution");
        } catch (error) {
            console.error('Error tracking parameters:', error);
            this.analyticsService.trackException(error);
        }
    }

    getPlainInfoDiseases2() {
        // Con el nombre original en inglés entre paréntesis cuando se muestra (hindi, árabe...)
        return this.topRelatedConditions
            .map((condition: any) => condition.showNameEn && condition.nameEn && condition.nameEn !== condition.name
                ? `${condition.name} (${condition.nameEn})`
                : condition.name)
            .join("\n");
    }

    // Nombre original en inglés de un diagnóstico mostrado (el propio nombre si no se tradujo);
    // null si el nombre no está en la lista
    englishDiseaseName(name: string): string | null {
        const condition = name ? this.topRelatedConditions.find((c: any) => c.name === name) : null;
        return condition ? (condition.nameEn || condition.name) : null;
    }

    /**
     * Verifica si iframeParams tiene datos reales (no solo un objeto vacío)
     */
    private hasIframeParams(): boolean {
        return this.iframeParams && Object.keys(this.iframeParams).length > 0;
    }

      async downloadResults() {
        if (!this.callingAnonymize) {
          try {
            this.generatingPDF = true;
            const pdfMakeModule = await import('pdfmake/build/pdfmake');
            const vfsFontsModule = await import('pdfmake/build/vfs_fonts');
      
            // Extraer los módulos correctamente
            const pdfMake = (pdfMakeModule as any).default || pdfMakeModule;
            const vfsFonts = (vfsFontsModule as any).default || vfsFontsModule;
      
            // Asignar VFS correctamente
            pdfMake.vfs = vfsFonts.vfs;
      
            const { PdfMakeService } = await import('app/shared/services/pdf-make.service');
            const pdfService = new PdfMakeService(this.translate);
      
            await pdfService.generateResultsPDF(
              this.medicalTextOriginal,
              this.topRelatedConditions,
              this.lang,
              pdfMake,
              this.brandingService.isEuMode()
            );
            this.generatingPDF = false;
            this.lauchEvent('Download results');
            this.donatePromptService.request('download');
      
          } catch (error) {
            this.generatingPDF = false;
            console.error('Error loading PDF service:', error);
            this.insightsService.trackException(error);
            // Sin PDF, ofrecer copiar los resultados como texto
            Swal.fire({
              icon: 'error',
              title: this.translate.instant('land.PDF could not be generated'),
              showCancelButton: true,
              confirmButtonText: this.translate.instant('land.Copy results'),
              cancelButtonText: this.translate.instant('generics.Close')
            }).then(result => {
              if (result.isConfirmed) {
                this.handleCopyFromModal();
              }
            });
          }
        }
      }

    getLiteral(literal: string) {
        return this.translate.instant(literal);
    }

    vote(valueVote: any) {
        this.sendingVote = true;
        let fileNames = '';
        if(this.selectedFiles.length > 0){
            fileNames = this.selectedFiles.map(file => file.name).join(', ');
        }

        // Con resultados del modo avanzado el voto se guarda con su modelo, para medir si convence más
        const votedModel = this.resultsAreAdvanced ? UndiagnosedPageComponent.ADVANCED_MODEL : this.model;
        var value = { value: this.symtpmsLabel + " " + this.medicalTextOriginal + " Call Text: " + this.medicalTextEng, myuuid: this.myuuid, lang: this.lang, vote: valueVote, topRelatedConditions: this.topRelatedConditions, versionModel: votedModel, fileNames: fileNames }
        this.subscription.add(this.apiDx29ServerService.opinion(value)
            .subscribe(async (res: any) => {
                // Sin los nombres de archivo: pueden llevar el nombre del paciente
                this.analyticsService.trackEvent("user_vote", { vote: valueVote, model: votedModel });

                this.sendingVote = false;
                // Tras un voto negativo se ofrece el modo avanzado; si lo lanza, el resto
                // del agradecimiento se omite esta vez
                if (valueVote === 'down' && this.canOfferAdvanced && await this.offerAdvanced('vote_down')) {
                    return;
                }
                this.showVoteFeedback(fileNames, valueVote === 'up');

            }, (err) => {
                if (err.error.message === 'Invalid request format or content') {
                    const msgError = this.translate.instant("generics.Invalid request format or content");
                    this.showError(msgError, err.error);
                } else {
                    const msgError = this.translate.instant("generics.error try again");
                    this.showError(msgError, err.error);
                }
                this.insightsService.trackException(err);
                console.log(err);
                this.sendingVote = false;
            }));
    }

    // Después de votar: la encuesta general la primera vez y, después, solo las gracias
    // askDonation: tras un voto positivo se pide la donación, cuando ya no hay nada delante
    private showVoteFeedback(fileNames: string, askDonation: boolean = false) {
        const requestDonation = () => {
            if (askDonation) {
                this.donatePromptService.request('rating');
            }
        };
        if (localStorage.getItem('showFeedbackDxGPT') == null || localStorage.getItem('showFeedbackDxGPT') != 'true') {
            let ngbModalOptions: NgbModalOptions = {
                backdrop: 'static',
                keyboard: false,
                ariaLabelledBy: 'feedback-modal-title',
                windowClass: 'ModalClass-lg'// xl, lg, sm
            };
            this.modalReference = this.modalService.open(FeedbackPageComponent, ngbModalOptions);

            // Pasar parámetros al componente del modal
            this.modalReference.componentInstance.setModel(this.model);
            this.modalReference.componentInstance.setSelectedFiles(fileNames);
            this.modalReference.componentInstance.setInferredProfile(this.inferredProfile);
            this.modalReference.result.then(requestDonation, requestDonation);
        } else {
            let msgSuccess = this.translate.instant("land.thanks");
            this.showSuccess(msgSuccess);
            requestDonation();
        }
    }

    // Webs que aún no tienen el análisis en profundidad. SaludGPT (Aragón), hasta que
    // apruebe que los casos se procesen con Claude (12-nov-2026). Va a la par con
    // ADVANCED_EXCLUDED_TENANT_PREFIXES en Server/services/advancedDiagnose.js.
    private static readonly ADVANCED_EXCLUDED_TENANT_PREFIXES = ['salud-gpt'];

    // Una vez por caso, sobre resultados del modelo normal
    get canOfferAdvanced(): boolean {
        const tenantId = String(environment.tenantId || '');
        if (UndiagnosedPageComponent.ADVANCED_EXCLUDED_TENANT_PREFIXES.some((prefix) => tenantId.startsWith(prefix))) {
            return false;
        }
        return this.topRelatedConditions.length > 0 &&
            !this.advancedUsedForCase &&
            !this.resultsAreAdvanced &&
            !this.callingAI;
    }

    // Pregunta por qué no convencieron los resultados y, si el usuario sigue, pide el
    // diagnóstico al modo avanzado. Devuelve si se lanzó.
    async offerAdvanced(source: 'vote_down' | 'button'): Promise<boolean> {
        if (!this.canOfferAdvanced) {
            return false;
        }
        this.lauchEvent(`Advanced offered - ${source}`);
        const escapeHtml = (text: string) => String(text)
            .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
        // Los motivos como botones grandes que se marcan al pulsar; el de confirmar
        // se activa al elegir uno
        const reasonButtons = this.advancedReasons.map((reason) =>
            `<button type="button" class="advanced-reason" role="radio" aria-checked="false" data-reason="${reason}">` +
            `<span class="advanced-reason__mark" aria-hidden="true"></span>` +
            `<span>${escapeHtml(this.translate.instant(`diagnosis.advanced.reasons.${reason}`))}</span></button>`
        ).join('');
        let selectedReason = '';
        const result = await Swal.fire({
            title: escapeHtml(this.translate.instant('diagnosis.advanced.title')),
            html: `<p class="advanced-intro">${escapeHtml(this.translate.instant('diagnosis.advanced.intro'))}</p>` +
                `<p class="advanced-question" id="advanced-question">${escapeHtml(this.translate.instant('diagnosis.advanced.question'))}</p>` +
                `<div class="advanced-reasons" role="radiogroup" aria-labelledby="advanced-question">${reasonButtons}</div>`,
            showCancelButton: true,
            confirmButtonText: this.translate.instant('diagnosis.advanced.confirm'),
            cancelButtonText: this.translate.instant('generics.Cancel'),
            reverseButtons: true,
            allowOutsideClick: false,
            customClass: { popup: 'dxgpt-advanced-modal' },
            didOpen: (popup: HTMLElement) => {
                const confirmButton = Swal.getConfirmButton();
                if (confirmButton) {
                    confirmButton.disabled = true;
                }
                const buttons = Array.from(popup.querySelectorAll<HTMLButtonElement>('.advanced-reason'));
                buttons.forEach((button) => button.addEventListener('click', () => {
                    buttons.forEach((other) => {
                        other.classList.toggle('is-selected', other === button);
                        other.setAttribute('aria-checked', String(other === button));
                    });
                    selectedReason = button.dataset['reason'] || '';
                    if (confirmButton) {
                        confirmButton.disabled = !selectedReason;
                    }
                }));
            },
            preConfirm: () => {
                if (!selectedReason) {
                    Swal.showValidationMessage(this.translate.instant('diagnosis.advanced.chooseReason'));
                    return false;
                }
                return selectedReason;
            }
        });
        if (!result.isConfirmed || !selectedReason) {
            this.lauchEvent(`Advanced declined - ${source}`);
            return false;
        }
        const reason = selectedReason;
        this.lauchEvent(`Advanced start - ${reason}`);
        this.loadMoreDiseases = false;
        this.callingAI = true;
        await this.callAI({ reason, source });
        return true;
    }

    countCharacters(text: string) {
        text = text.trim();
        if (text === '') {
          return 0;
        }
        return text.length;
      }

    resizeTextArea() {
        if (this.textAreas) {
            this.textAreas.forEach(textArea => {
                const element = textArea.nativeElement;
                const maxHeight = 500; // altura máxima en píxeles
                
                // Reset height before recalculating
                element.style.height = 'auto';
                // Set new height
                const newHeight = element.scrollHeight;
                // Ensure height is between min and max values
                const finalHeight = Math.min(Math.max(newHeight, 100), maxHeight);
                element.style.height = finalHeight + 'px';
                
                // Add scrolling if content exceeds max height
                element.style.overflowY = newHeight > maxHeight ? 'auto' : 'hidden';
            });
        }
    }

    autoResize(event: Event) {
        const textarea = event.target as HTMLTextAreaElement;
        textarea.style.height = 'auto';
        textarea.style.height = textarea.scrollHeight + 'px';
      }

    private resizeTextAreaFunc(elements: QueryList<ElementRef>) {
        elements.forEach((element: ElementRef) => {
            const nativeElement = element.nativeElement;
            this.renderer.listen(nativeElement, 'input', () => {
                let height = nativeElement.scrollHeight;
                if (height < 50) height = 50;
                this.renderer.setStyle(nativeElement, 'height', `auto`);
                this.renderer.setStyle(nativeElement, 'height', `${height}px`);
            });
            let height = nativeElement.scrollHeight;
            if (height < 50) height = 50;
            this.renderer.setStyle(nativeElement, 'height', `${height}px`);
        });
    }

    showContentInfoAPP(contentInfoAPP: any) {
        var nameEvent = 'showContentInfoAPP';
        this.lauchEvent(nameEvent);
        let ngbModalOptions: NgbModalOptions = {
            windowClass: 'ModalClass-lg',// xl, lg, sm
            ariaLabelledBy: 'infoapp-title'
        };
        if (this.modalReference != undefined) {
            this.modalReference.close();
            this.modalReference = undefined;
        }
        this.modalReference = this.modalService.open(contentInfoAPP, ngbModalOptions);
    }

    dataAnonymize(anonymization: any) {
        this.hasAnonymize = false;
        this.resultAnonymized = '';
        this.copyResultAnonymized = '';

                if (anonymization.hasPersonalInfo) {
                    this.resultAnonymized = anonymization.anonymizedTextHtml;
                    this.copyResultAnonymized = anonymization.anonymizedText;
                    this.medicalTextOriginal = this.copyResultAnonymized;
                    this.medicalTextEng = this.copyResultAnonymized;
                    this.hasAnonymize = true;
                    this.caseTextMasked = true;
                    if (!localStorage.getItem('dontShowSwal')) {
                        const detectePer = this.translate.instant("diagnosis.detected personal information");
                        const procDelete = this.translate.instant("diagnosis.proceeded to delete");
                        const msgcheck = this.translate.instant("land.check");
                        Swal.fire({
                            icon: 'info',
                            html: `<p>${detectePer}</p><p>${procDelete}</p><br><br><input type="checkbox" id="dont-show-again" class="me-1">${msgcheck}`,
                            showCancelButton: false,
                            showConfirmButton: true,
                            allowOutsideClick: false
                        }).then((result) => {
                            if ((document.getElementById('dont-show-again') as HTMLInputElement).checked) {
                                localStorage.setItem('dontShowSwal', 'true');
                            }
                        });
                    } else {
                        this.mostrarFinalizacionAnonimizado(true);
                    }
                }else{
                    this.hasAnonymize = false;
                    this.mostrarFinalizacionAnonimizado(false);
                }
            
    }

    mostrarFinalizacionAnonimizado(detectedText: boolean) {
        if (this.tienePrisa) {
            const message = detectedText 
                ? this.translate.instant("diagnosis.correctly anonymized") 
                : this.translate.instant("diagnosis.not detected personal information");
            
            Swal.fire({
                icon: 'success',
                html: message,
                showCancelButton: false,
                showConfirmButton: true,
                allowOutsideClick: false
            }).then((result) => {
                if (this.modalReference != undefined) {
                    this.modalReference.close();
                    this.modalReference = undefined;
                }
            });
    
            this.tienePrisa = false;
        }
    }

    openAnonymize(contentviewDoc: any) {
        let ngbModalOptions: NgbModalOptions = {
            keyboard: false,
            windowClass: 'ModalClass-sm', // xl, lg, sm
            ariaLabelledBy: 'anonymized-title'
        };
        if (this.modalReference != undefined) {
            this.modalReference.close();
            this.modalReference = undefined;
        }
        this.modalReference = this.modalService.open(contentviewDoc, ngbModalOptions);
    }

    closeModal() {
        if (this.modalReference != undefined) {
            this.modalReference.close();
            this.modalReference = undefined;
        }
    }

    /**
     * «Añadir imagen o documento» desde Editar descripción: vuelve al paso 1 con el texto
     * y los ficheros de antes y abre el selector, para añadir lo que faltaba y repetir el
     * análisis completo (no se puede añadir a una subida ya analizada).
     * Se parte del texto del modal, que conserva las respuestas de «Mejorar resultados» y
     * lo editado. Si ya incluía el contenido de algún documento, al reenviarlo queda
     * repetido; el resumen del servidor lo junta, y así no se pierde nada de lo escrito.
     */
    async addFilesFromEdit() {
        if (this.callingAI) {
            return;
        }
        const text = this.editmedicalText;
        this.lauchEvent('Add file from edit');
        this.closeModal();
        this.medicalTextOriginal = text;
        this.medicalTextEng = text;
        await this.goPrevious(true);
        // El clic del modal aún cuenta como gesto del usuario, así que el navegador deja abrir el selector
        this.mainFileInput?.nativeElement.click();
    }

    async openDescripModal(panel: any) {
        let ngbModalOptions: NgbModalOptions = {
            keyboard: true,
            windowClass: 'ModalClass-lg',// xl, lg, sm
            ariaLabelledBy: 'edit-description-title'
        };
        this.editmedicalText = this.medicalTextOriginal;
        this.modalReference = this.modalService.open(panel, ngbModalOptions);
        await this.delay(500);
      setTimeout(() => {
        const modalElement = document.getElementById('textareaedit');
        if (modalElement) {
          this.textareaEdit = new ElementRef(modalElement);
          if (this.textareaEdit) {
            const textarea = this.textareaEdit.nativeElement as HTMLTextAreaElement;
            this.resizeTextArea2(textarea);
          }
        }
      }, 0);       
        
    }

    resizeTextArea2(textarea: HTMLTextAreaElement) {
        const maxHeight = 500; // altura máxima en píxeles
        
        textarea.style.height = 'auto';
        const newHeight = textarea.scrollHeight + 10;
        const finalHeight = Math.min(Math.max(newHeight, 100), maxHeight);
        textarea.style.height = finalHeight + 'px';
        textarea.style.overflowY = newHeight > maxHeight ? 'auto' : 'hidden';
    }

    async checkText() {
        this.showErrorCall1 = false;
        if (this.callingAI || (!this.hasDiagnosticImages && this.editmedicalText.length < 15)) {
            this.showErrorCall1 = true;
            let text = this.translate.instant("land.required");
            if (this.editmedicalText.length > 0) {
                let introText = this.translate.instant("land.charactersleft", {
                    value: (15 - this.editmedicalText.length)
                })
                text = text + '<br><br>' + introText;
            }
            let introText2 = this.translate.instant("land.recommended");
            text = text + '<br><br>' + introText2;
            this.showValidationError(
                text,
                this.callingAI ? 'request_in_progress' : 'description_too_short'
            );
        }
        if (!this.showErrorCall1) {
            let characters = this.countCharacters(this.editmedicalText);
            if (characters > 400000) {
                Swal.fire({
                  title: this.translate.instant("generics.textTooLongMax"),
                  text: this.translate.instant("generics.textTooLongMaxModel"),
                  icon: 'info',
                  confirmButtonText: 'Ok'
                });
                return;
              }
            if(characters > 8000) {
                let errorMessage = this.translate.instant("generics.excessCharacters", {
                    excessCharacters: characters
                });
                this.insightsService.trackEvent(errorMessage);
                Swal.fire({
                    title: this.translate.instant("generics.textTooLongMax"),
                    html: this.translate.instant("generics.textTooLongMaxMessage") + '<br><br>' + this.translate.instant("generics.recommendedLength") + '<br><br>' + this.translate.instant("generics.aiSummaryWarning"),
                    icon: 'info',
                    showDenyButton: true,
                    confirmButtonText: this.translate.instant("generics.ShortenWithAI"),
                    denyButtonText: this.translate.instant("generics.Shorten"),
                    allowOutsideClick: false
                }).then(async (result) => {
                    if (result.isConfirmed) {
                        this.callAIForSummary('edit');
                    } else {
                        await this.delay(400);
                        document.getElementById('textareaedit')?.scrollIntoView({ behavior: "smooth" });
                    }
                });
                return;
            }
            if(characters > 3000) {
                Swal.fire({
                    title: this.translate.instant("generics.textTooLong"),
                    html: this.translate.instant("generics.textTooLongOptions") + '<br><br>' + this.translate.instant("generics.aiSummaryWarning"),
                    icon: 'info',
                    showCancelButton: true,
                    showDenyButton: true,
                    confirmButtonText: this.translate.instant("generics.Continue"),
                    denyButtonText: this.translate.instant("generics.ShortenWithAI"),
                    cancelButtonText: this.translate.instant("generics.Shorten"),
                    allowOutsideClick: false
                }).then(async (result) => {
                    if (result.isConfirmed) {
                        this.closeModal();
                        this.medicalTextOriginal = this.editmedicalText;
                        this.finishEditDescription();
                    } else if (result.isDenied) {
                        this.callAIForSummary('edit');
                    } else if (result.isDismissed) {
                        await this.delay(400);
                        document.getElementById('textareaedit')?.scrollIntoView({ behavior: "smooth" });
                    }
                });
                return;
            }
            this.closeModal();
            this.medicalTextOriginal = this.editmedicalText;
            this.finishEditDescription();
        }
    }

    finishEditDescription() {
        this.medicalTextEng = this.medicalTextOriginal;
        this.differentialTextOriginal = '';
        this.differentialTextTranslated = '';
        this.callAI();
    }


    // Nuevos métodos para la funcionalidad de preguntas de seguimiento
    
    async handleFollowUpResponse(contentFollowUp?: any, contentEditDescription?: any) {
        if(!this.medicalTextEng?.trim() && !this.hasDiagnosticImages){
            // Mostrar Swal invitando a editar la descripción
            Swal.fire({
                title: this.isEuMode() ? this.translate.instant('diagnosis.Improve patient descriptionEu') : this.translate.instant('diagnosis.Improve patient description'),
                html: `
                    <div style="text-align: left;">
                        <p><strong>${this.translate.instant('diagnosis.Please add clinical information')}</strong></p>
                        <p>${this.translate.instant('diagnosis.Include only age group, sex (if typical), main symptom, and reason for imaging')}</p>
                        <p><em>${this.translate.instant('diagnosis.Examples')}:</em></p>
                        <ul>
                            <li>"${this.translate.instant('diagnosis.young male with sudden chest pain')}"</li>
                            <li>"${this.translate.instant('diagnosis.adult woman with cough and fever')}"</li>
                        </ul>
                        <p><strong>${this.translate.instant('diagnosis.Keep it ≤ 3 sentences')}</strong></p>
                    </div>
                `,
                icon: 'info',
                confirmButtonText: this.translate.instant('diagnosis.Edit description'),
                showCancelButton: true,
                cancelButtonText: this.translate.instant('generics.Cancel'),
                allowOutsideClick: false
            }).then((result) => {
                if (result.isConfirmed) {
                    // Abrir el modal de edición de descripción
                    this.openDescripModal(contentEditDescription);
                }
            });
            return;
        }
        this.showFollowUpQuestions = false;
        
        // Si el usuario no encuentra relevantes los diagnósticos, generamos preguntas de seguimiento
        this.lauchEvent("FollowUp - Solicitar más información");
        
        if (contentFollowUp) {
            let ngbModalOptions: NgbModalOptions = {
                backdrop: 'static',
                keyboard: false,
                windowClass: 'ModalClass-lg',
                ariaLabelledBy: 'followup-title'
            };
            
            this.loadingFollowUpQuestions = true;
            
            if (this.modalReference != undefined) {
                this.modalReference.close();
            }
            
            this.modalReference = this.modalService.open(contentFollowUp, ngbModalOptions);
            
            // Generar preguntas de seguimiento basadas en la descripción actual
            await this.generateFollowUpQuestions();
        }
    }

    private abortFollowUpWithoutCase(eventName: string): void {
        this.loadingFollowUpQuestions = false;
        this.processingFollowUpAnswers = false;
        if (this.modalReference != undefined) {
            this.modalReference.close();
            this.modalReference = undefined;
        }
        this.hypothesisFollowUpDisease = '';
        this.lauchEvent(eventName);
        this.insightsService.trackException(eventName);
        Swal.fire({
            icon: 'info',
            html: this.translate.instant("land.required"),
            showCancelButton: false,
            showConfirmButton: true,
            allowOutsideClick: false
        });
    }

    async openHypothesisFollowUp(contentFollowUp: any) {
        const description = this.medicalTextOriginal || this.medicalTextEng;
        if (!description?.trim() && !this.currentUploadId) {
            this.abortFollowUpWithoutCase('FollowUp - no case');
            return;
        }
        this.hypothesisFollowUpDisease = this.selectedDisease;
        this.followUpQuestions = [];
        this.followUpAnswers = {};
        this.loadingFollowUpQuestions = true;
        this.lauchEvent("Hypothesis FollowUp - Open");

        const ngbModalOptions: NgbModalOptions = {
            backdrop: 'static',
            keyboard: false,
            windowClass: 'ModalClass-lg',
            ariaLabelledBy: 'followup-title'
        };

        if (this.modalReference != undefined) {
            this.modalReference.close();
        }

        this.modalReference = this.modalService.open(contentFollowUp, ngbModalOptions);
        await this.generateFollowUpQuestions(this.hypothesisFollowUpDisease);
    }

    changeModeFunctionality(){
        const currentTime = new Date().getTime();
        
        // Reiniciar contador si han pasado más de 3 segundos desde el último clic
        if (currentTime - this.lastClickTime > 3000) {
            this.clickCounter = 0;
        }
        
        // Incrementar contador y actualizar tiempo
        this.clickCounter++;
        this.lastClickTime = currentTime;
        
        // Cambiar modeFunctionality solo si se han registrado 5 clics rápidos
        if (this.clickCounter >= 5) {
            this.modeFunctionality = !this.modeFunctionality;
            this.clickCounter = 0; // Reiniciar contador después de activar
            console.log('Modo de funcionalidad cambiado:', this.modeFunctionality);
        }
    }

    async handleERResponse(contentFollowUp?: any) {
        if (!this.medicalTextOriginal?.trim() && !this.currentUploadId) {
            this.abortFollowUpWithoutCase('ER Questions - no case');
            return;
        }
        if (!(await this.confirmCountry())) {
            return;
        }
        this.showFollowUpQuestions = false;
        
        // Si el usuario no encuentra relevantes los diagnósticos, generamos preguntas de seguimiento
        this.lauchEvent("FollowUp - Solicitar más información");
        
        if (contentFollowUp) {
            let ngbModalOptions: NgbModalOptions = {
                backdrop: 'static',
                keyboard: false,
                windowClass: 'ModalClass-lg',
                ariaLabelledBy: 'followup-title'
            };
            
            this.loadingFollowUpQuestions = true;
            
            if (this.modalReference != undefined) {
                this.modalReference.close();
            }
            
            this.modalReference = this.modalService.open(contentFollowUp, ngbModalOptions);
            
            // Generar preguntas de seguimiento basadas en la descripción actual
            await this.generateERQuestions();
        }
    }

    

    async generateERQuestions() {
        if (!this.medicalTextOriginal?.trim() && !this.currentUploadId) {
            this.abortFollowUpWithoutCase('ER Questions - no case');
            return;
        }
        // Llamar a la API para generar preguntas de seguimiento
        const value = {
            description: this.medicalTextOriginal,
            myuuid: this.myuuid,
            lang: this.lang,
            timezone: this.timezone,
            countryCode: this.countryContext.code || undefined,
            uploadId: this.currentUploadId || undefined
        };

        this.subscription.add(
            this.apiDx29ServerService.generateERQuestions(value).subscribe(
                (res: any) => {
                    if (res.result === 'success' && res.data && res.data.questions) {
                        this.followUpQuestions = res.data.questions;
                        this.followUpAnswers = {};
                        this.loadingFollowUpQuestions = false;
                    } else {
                        this.handleFollowUpQuestionsError(res);
                    }
                },
                (err) => {
                    this.handleFollowUpQuestionsError(err);
                }
            )
        );
    }
    
    async generateFollowUpQuestions(focusDisease: string = '') {
        const description = focusDisease ? (this.medicalTextOriginal || this.medicalTextEng) : this.medicalTextEng;
        if (!description?.trim() && !this.currentUploadId) {
            this.abortFollowUpWithoutCase('FollowUp - no case');
            return;
        }
        // En inglés (diagnosis_en) si la respuesta se tradujo; diseases_en evita otra traducción.
        // Un nombre que no está en la lista puede ir traducido: entonces lo traduce el servidor.
        const focusDiseaseEn = focusDisease ? this.englishDiseaseName(focusDisease) : null;
        // Llamar a la API para generar preguntas de seguimiento
        const value = {
            description,
            diseases: focusDisease ? (focusDiseaseEn || focusDisease) : this.diseaseListEn.slice(0, 5).join(', '),
            diseases_en: !focusDisease || focusDiseaseEn !== null,
            myuuid: this.myuuid,
            lang: this.lang,
            timezone: this.timezone,
            mode: focusDisease ? 'hypothesis' : 'general',
            detectedLanguage: focusDisease ? this.detectedLang : undefined,
            countryCode: this.countryContext.code || undefined,
            uploadId: this.currentUploadId || undefined
        };
        
        this.subscription.add(
            this.apiDx29ServerService.generateFollowUpQuestions(value).subscribe(
                (res: any) => {
                    if (res.result === 'success' && res.data && res.data.questions) {
                        this.followUpQuestions = res.data.questions;
                        this.followUpAnswers = {};
                        this.loadingFollowUpQuestions = false;
                    } else {
                        this.handleFollowUpQuestionsError(res);
                    }
                },
                (err) => {
                    this.handleFollowUpQuestionsError(err);
                }
            )
        );
    }
    
    handleFollowUpQuestionsError(err: any) {
        console.log(err);
        let msgError = this.translate.instant("generics.error try again");
        if (err && err.error && err.error.message) {
            msgError = this.translate.instant("generics.error try again");
        }
        this.showError(msgError, err);
        this.loadingFollowUpQuestions = false;
        if (this.modalReference != undefined) {
            this.modalReference.close();
        }
        this.hypothesisFollowUpDisease = '';
    }
    
    updateFollowUpAnswer(questionIndex: number, answer: string) {
        this.followUpAnswers[questionIndex] = answer;
    }
    
    hasAnswers(): boolean {
        return Object.values(this.followUpAnswers).some(
            (answer) => typeof answer === 'string' && answer.trim().length > 0
        );
    }
    
    async processFollowUpAnswers() {
        if (!this.hasAnswers()) {
            const msgError = this.translate.instant("land.Please answer at least one question");
            this.showValidationError(msgError, 'no_followup_answers');
            return;
        }
        
        this.processingFollowUpAnswers = true;
        
        // Preparar las respuestas para enviarlas
        const answeredQuestions = [];
        
        for (let i = 0; i < this.followUpQuestions.length; i++) {
            // Solo incluir preguntas que tienen respuestas
            if (this.followUpAnswers[i] && this.followUpAnswers[i].trim() !== '') {
                // Asegurarnos de extraer correctamente el texto de la pregunta
                // Si followUpQuestions[i] es un string, usarlo directamente
                // Si es un objeto, intentar acceder a la propiedad de texto adecuada
                let questionText = this.followUpQuestions[i];
                
                // Si questionText es un objeto y tiene una propiedad de texto
                if (typeof questionText === 'object' && questionText !== null) {
                    // Intentar diferentes propiedades comunes para el texto de la pregunta
                    questionText = questionText.text || questionText.question || 
                                 questionText.content || questionText.value || 
                                 JSON.stringify(questionText);
                }
                
                answeredQuestions.push({
                    question: questionText,
                    answer: this.followUpAnswers[i]
                });
            }
        }
        
        const isHypothesisFollowUp = this.hypothesisFollowUpDisease !== '';

        // Llamar a la API para procesar las respuestas y actualizar la descripción
        const value = { 
            description: isHypothesisFollowUp ? (this.medicalTextOriginal || this.medicalTextEng) : this.medicalTextEng,
            answers: answeredQuestions,
            myuuid: this.myuuid,
            lang: this.lang,
            timezone: this.timezone,
            mode: isHypothesisFollowUp ? 'hypothesis' : 'general',
            detectedLanguage: isHypothesisFollowUp ? this.detectedLang : undefined,
            uploadId: this.currentUploadId || undefined
        };
        if(this.modeFunctionality && this.medicalTextEng ==''){
            value.description = this.medicalTextOriginal;
        }
        if (!value.description?.trim() && !this.currentUploadId) {
            this.abortFollowUpWithoutCase('Process FollowUp - no case');
            return;
        }
        

        this.subscription.add(
            this.apiDx29ServerService.processFollowUpAnswers(value).subscribe(
                async (res: any) => {
                    if (res.result === 'success' && res.data && res.data.updatedDescription) {
                        const updatedDescription = await this.fitDescription(res.data.updatedDescription);
                        if (updatedDescription === null) {
                            this.processingFollowUpAnswers = false;
                            return;
                        }
                        // Actualizar la descripción con la información adicional
                        this.medicalTextOriginal = updatedDescription;
                        this.medicalTextEng = updatedDescription;
                        
                        // Cerrar el modal
                        if (this.modalReference != undefined) {
                            this.modalReference.close();
                        }
                        
                        // Realizar una nueva búsqueda con la descripción actualizada
                        this.processingFollowUpAnswers = false;
                        this.hypothesisFollowUpDisease = '';
                        this.callAI();
                        
                        this.lauchEvent(isHypothesisFollowUp ? "Hypothesis FollowUp - Updated" : "FollowUp - Descripción actualizada");
                    } else {
                        this.handleProcessFollowUpAnswersError(res);
                    }
                },
                (err) => {
                    this.handleProcessFollowUpAnswersError(err);
                }
            )
        );
    }
    
    handleProcessFollowUpAnswersError(err: any) {
        console.log(err);
        let msgError = this.translate.instant("generics.error try again");
        if (err && err.error && err.error.message) {
            msgError = this.translate.instant("generics.error try again");
        }
        this.showError(msgError, err);
        this.processingFollowUpAnswers = false;
    }
    
    skipFollowUpQuestions() {
        if (this.modalReference != undefined) {
            this.modalReference.close();
        }
        const eventName = this.hypothesisFollowUpDisease ? "Hypothesis FollowUp - Skip" : "FollowUp - Omitir preguntas";
        this.hypothesisFollowUpDisease = '';
        this.lauchEvent(eventName);
    }

    // Las respuestas del follow-up y «Recalcular diferencial» alargan la
    // descripción sin pasar por checkPopup. Devuelve null si el usuario cancela.
    private async fitDescription(text: string): Promise<string | null> {
        const max = UndiagnosedPageComponent.MAX_DESCRIPTION_CHARS;
        if (this.countCharacters(text) <= max) {
            return text;
        }
        this.lauchEvent('Description too long after update');
        const choice = await Swal.fire({
            title: this.translate.instant("generics.textTooLongMax"),
            html: this.translate.instant("generics.textTooLongMaxMessage") + '<br><br>' + this.translate.instant("generics.aiSummaryWarning"),
            icon: 'info',
            showCancelButton: true,
            confirmButtonText: this.translate.instant("generics.ShortenWithAI"),
            cancelButtonText: this.translate.instant("generics.Cancel"),
            allowOutsideClick: false
        });
        if (!choice.isConfirmed) {
            return null;
        }

        Swal.fire({
            title: this.translate.instant("generics.Please wait"),
            html: this.translate.instant("generics.summarizingText"),
            showConfirmButton: false,
            allowOutsideClick: false,
            allowEscapeKey: false
        });
        try {
            const res: any = await firstValueFrom(this.apiDx29ServerService.summarizeText({
                description: text,
                myuuid: this.myuuid,
                lang: this.lang,
                timezone: this.timezone
            }));
            const summary = res?.result === 'success' ? (res.data?.summary || '') : '';
            if (summary && this.countCharacters(summary) <= max) {
                return summary;
            }
            this.showError(this.translate.instant("generics.error try again"), res);
        } catch (err) {
            this.showError(this.translate.instant("generics.error try again"), err);
        }
        return null;
    }

    callAIForSummary(option: string) {
        Swal.fire({
            title: this.translate.instant("generics.Please wait"),
            html: this.translate.instant("generics.summarizingText"),
            showCancelButton: false,
            showConfirmButton: false,
            allowOutsideClick: false,
            allowEscapeKey: false
        });

        let text = '';
        if(option == 'edit'){
            text = this.editmedicalText;
        } else {
            text = this.medicalTextOriginal;
        }
        const value = {
            description: text,
            myuuid: this.myuuid,
            lang: this.lang,
            timezone: this.timezone
        };

        this.subscription.add(
            this.apiDx29ServerService.summarizeText(value).subscribe(
                async (res: any) => {
                    if (res.result === 'success' && res.data && res.data.summary) {
                        if(option == 'edit'){
                            this.editmedicalText = res.data.summary;
                        } else {
                            this.medicalTextOriginal = res.data.summary;
                            this.medicalTextEng = res.data.summary;
                        }
                        Swal.close();
                        
                        // Usar setTimeout para asegurar que el DOM se actualice antes de redimensionar
                        setTimeout(async () => {
                            if(option=='edit'){
                                await this.delay(500);
                                setTimeout(() => {
                                  const modalElement = document.getElementById('textareaedit');
                                  if (modalElement) {
                                    this.textareaEdit = new ElementRef(modalElement);
                                    if (this.textareaEdit) {
                                      const textarea = this.textareaEdit.nativeElement as HTMLTextAreaElement;
                                      this.resizeTextArea2(textarea);
                                    }
                                  }
                                }, 0);
                            }else{
                                if (this.textAreas) {
                                    this.textAreas.forEach(textArea => {
                                        const element = textArea.nativeElement;
                                        element.style.height = 'auto';
                                        element.style.height = element.scrollHeight + 'px';
                                        // Asegurar un tamaño mínimo
                                        if (element.scrollHeight < 100) {
                                            element.style.height = '100px';
                                        }
                                    });
                                }
                            }
                            
                            
                            Swal.fire({
                                icon: 'info',
                                title: this.translate.instant("generics.Please review the summary"),
                                showConfirmButton: true,
                                allowOutsideClick: true,
                                didClose: () => {
                                    if(option=='edit'){
                                        document.getElementById('textareaedit')?.scrollIntoView({ behavior: "smooth" });
                                    }else{
                                        document.getElementById('initsteps')?.scrollIntoView({ behavior: "smooth" });
                                    }
                                }
                            });
                        }, 0);
                    } else {
                        this.handleSummarizeError(res);
                    }
                },
                (err) => {
                    this.handleSummarizeError(err);
                }
            )
        );
    }

    handleSummarizeError(err: any) {
        console.log(err);
        let msgError = this.translate.instant("generics.error try again");
        if (err && err.error && err.error.message) {
            msgError = this.translate.instant("generics.error try again");
        }
        this.showError(msgError, err);
    }

    // Método para iniciar la animación de typing
    startTypingAnimation() {
        // Limpiar cualquier intervalo existente
        if (this.typingInterval) {
            clearInterval(this.typingInterval);
        }
        
        // Asegurarse de que fullPlaceholderText esté actualizado si aún no se ha establecido
        if (!this.fullPlaceholderText) {
            this.fullPlaceholderText = this.translate.instant('land.Placeholder help');
        }
        
        this.textareaPlaceholder = '';
        
        let currentIndex = 0;
        const charsPerStep = 3; // Mostrar 3 caracteres en cada paso
        
        // Crear un nuevo intervalo para el efecto de typing
        this.typingInterval = setInterval(() => {
            if (currentIndex < this.fullPlaceholderText.length) {
                // Determinar cuántos caracteres añadir en este paso
                const charsToAdd = Math.min(charsPerStep, this.fullPlaceholderText.length - currentIndex);
                this.textareaPlaceholder = this.fullPlaceholderText.substring(0, currentIndex + charsToAdd);
                currentIndex += charsToAdd;
            } else {
                // Una vez completado, detener el intervalo
                clearInterval(this.typingInterval);
            }
        }, 40); // Velocidad de typing moderada
    }

    focusTextArea() {
        // Detener la animación y limpiar el placeholder
        if (this.typingInterval) {
            clearInterval(this.typingInterval);
        }
        this.textareaPlaceholder = '';
        if (!this.focusEventSent) {
            this.focusEventSent = true;
            this.lauchEvent('Input - focus');
        }
    }

    onMainTextInput(value: string): void {
        if (!this.firstTextEventSent && (value || '').trim().length > 0) {
            this.firstTextEventSent = true;
            this.lauchEvent('Input - first text');
        }
    }

    restorePlaceholder() {
        if (!this.medicalTextOriginal || this.medicalTextOriginal.trim() === '') {
            // Reiniciar la animación
            this.startTypingAnimation();
        }
    }

    onFilesSelected(event: any) {
        if (event.target.files && event.target.files.length > 0) {
            const newFiles = Array.from(event.target.files) as File[];
            this.validateAndAddFiles(newFiles);
            event.target.value = '';
        }
    }

    removeFile(index: number) {
        if (this.callingAI) {
            return;
        }
        const removedFile = this.selectedFiles[index];
        if (removedFile) {
            this.fileProcessingStatuses.delete(this.getFileKey(removedFile));
        }
        this.selectedFiles.splice(index, 1);
        this.invalidateAnalysis();
        this.lauchEvent(
            removedFile?.type?.startsWith('image/')
                ? 'Image file removed'
                : 'Document file removed'
        );
    }

    async analyzeMultimodal() {
        if (!(await this.startSearchAfterPaint())) {
            return;
        }
        if (!(await this.confirmCountry())) {
            return;
        }
        this.multimodalRequestSubscription?.unsubscribe();
        this.multimodalRequestSubscription = null;
        this.multimodalPreprocessingCompleted = false;
        const runId = ++this.activeMultimodalRun;
        this.failedDocumentNames = [];
        this.notMedicalImageNames = [];
        this.lastMultimodalCorrelationId = '';
        this.setAllFileStatuses('processing');
        // Mostrar spinner con Swals
        Swal.close();
        Swal.fire({
            html: '<p>' + this.translate.instant("land.swalMultimodal") + '</p>' +
                  '<p>' + this.translate.instant("land.swal2Multimodal") + '</p>' +
                  '<p>' + this.translate.instant("land.swal3Multimodal") + '</p>' +
                  '<p><em class="primary fa fa-spinner fa-3x fa-spin fa-fw"></em></p>',
            showCancelButton: true,
            showConfirmButton: false,
            cancelButtonText: this.translate.instant("generics.Cancel"),
            allowOutsideClick: false,
            allowEscapeKey: false
        }).then((event) => {
            if (event.dismiss == Swal.DismissReason.cancel) {
                this.cancelMultimodalRun(runId);
                this.lauchEvent('User cancelled multimodal analysis');
            }
        });

        this.lauchEvent('Analyze multimodal started');
        this.callingAI = true;
        const formData = new FormData();
        // Los campos pequeños van antes que los ficheros: si la subida se corta a
        // mitad, Multer ya ha leído myuuid y queda identificado en telemetría.
        formData.append('text', this.medicalTextOriginal || '');
        formData.append('lang', this.lang || 'es');
        formData.append('myuuid', this.myuuid || '');
        if (this.timezone) {
            formData.append('timezone', this.timezone);
        }
        if (this.countryContext.code) {
            formData.append('countryCode', this.countryContext.code);
        }
        const iframeParams = this.filterIframeParams(this.iframeParams);
        if (Object.keys(iframeParams).length > 0) {
            formData.append('iframeParams', JSON.stringify(iframeParams));
        }
        // Cada análisis parte de cero: se envían todos los ficheros y el
        // servidor crea un uploadId nuevo. No se reutiliza nada del anterior.
        this.clearUploadReference();
        const filesSubmitted = this.selectedFiles;
        // Permitir hasta 5 documentos y 5 imágenes según backend
        // Usar las constantes de la clase para consistencia
        let docCount = 0;
        let imgCount = 0;
        for (const file of filesSubmitted) {
            if (
                docCount < this.multimodalUploadLimits.maxDocuments &&
                UndiagnosedPageComponent.SUPPORTED_DOC_TYPES.includes(file.type)
            ) {
                formData.append('document', file);
                docCount++;
            } else if (
                imgCount < this.multimodalUploadLimits.maxImages &&
                UndiagnosedPageComponent.SUPPORTED_IMAGE_TYPES.includes(file.type)
            ) {
                formData.append('image', file);
                imgCount++;
            }
            if (
                docCount >= this.multimodalUploadLimits.maxDocuments &&
                imgCount >= this.multimodalUploadLimits.maxImages
            ) break;
        }

        // El spinner sigue abierto mientras se negocia y abre el WebSocket (en redes
        // lentas tarda varios segundos) y su botón Cancelar sigue funcionando. Si
        // conecta, el Swal de progreso lo sustituye; si falla, lo cierra showError.

        try {
            await this.connectWebSocket(runId);
        } catch (error) {
            if (runId !== this.activeMultimodalRun) {
                return;
            }
            if (error instanceof WebSocketConnectCancelled) {
                // Otra petición más reciente se ha quedado con la conexión. Este
                // análisis no llegó a enviarse; los botones y el diálogo son de la otra.
                this.activeMultimodalRun += 1;
                this.setAllFileStatuses('pending');
                return;
            }
            console.error('Error connecting WebSocket:', error);
            this.setAllFileStatuses('error');
            this.callingAI = false;
            if (this.webSocket) {
                this.webSocket.close();
                this.webSocket = null;
            }
            this.isWebSocketConnected = false;
            this.activeMultimodalRun += 1;
            this.showError(this.translate.instant("generics.error try again"), error);
            return;
        }
        if (runId !== this.activeMultimodalRun) {
            return;
        }
        

        const uploadBytes = filesSubmitted.reduce((total, file) => total + (file.size || 0), 0);
        const htmlContent = '<p>' + this.translate.instant("land.swal") + '</p>' + 
          '<p>' + this.translate.instant("land.swal2") + '</p>' + 
          '<p>' + this.translate.instant("land.swal3") + '</p>' + 
          `<div id="websocket-progress" style="margin: 18px 0 10px 0; padding: 12px 18px; background: rgba(30,34,40,0.95); border-radius: 14px; box-shadow: 0 2px 12px rgba(0,0,0,0.18); border: 1px solid #23272f;">
            <div id="progress-message" style="margin-bottom: 8px; font-weight: 500; color: #e0e0e0; font-size: 15px; letter-spacing: 0.01em; font-family: 'Inter', 'Segoe UI', Arial, sans-serif;">${this.getProgressMessage('ai_processing')}</div>
            <div style="width: 100%; height: 18px; background: #23272f; border-radius: 9px; overflow: hidden; border: 1px solid #353b45;">
              <div id="progress-bar" style="width: 5%; height: 100%; background: linear-gradient(90deg, #43e97b 0%, #38f9d7 100%); transition: width 0.5s cubic-bezier(.4,2.3,.3,1); border-radius: 9px; min-width: 10px; box-shadow: 0 1px 6px #43e97b44;"></div>
            </div>
            <div style="margin-top: 6px; font-size: 12px; color: #b0b6bb; text-align: right; font-family: 'Inter', 'Segoe UI', Arial, sans-serif;">
              <span id="progress-percentage">5%</span>
            </div>
            <div id="upload-progress" style="display: none; margin-top: 10px; font-size: 13px; color: #43e97b; text-align: left; font-family: 'Inter', 'Segoe UI', Arial, sans-serif;"></div>
            ${uploadBytes > UndiagnosedPageComponent.SLOW_UPLOAD_WARNING_BYTES
              ? `<div id="upload-slow-warning" style="margin-top: 10px; font-size: 13px; color: #f5c26b; text-align: left; font-family: 'Inter', 'Segoe UI', Arial, sans-serif;">${this.translatedProgressMessage('progress.upload_slow_warning', 'Uploading may take a while on mobile connections. Keep this window open.')}</div>`
              : ''}
          </div>`;

        Swal.fire({
            html: htmlContent,
            showCancelButton: true,
            showConfirmButton: false,
            cancelButtonText: this.translate.instant("generics.Cancel"),
            allowOutsideClick: false,
            allowEscapeKey: false,
            customClass: {
                popup: 'dxgpt-modal-loading'
            }
        }).then((event) => {
            if (event.dismiss == Swal.DismissReason.cancel) {
                this.cancelMultimodalRun(runId);
                this.lauchEvent('User cancelled multimodal analysis');
            }
        });

        // Inicializar progreso para WebSocket
        this.serverProgressReceived = false;
        // Cada pasada empieza con la barra a cero y sin avance simulado
        this.stopProgressCreep();
        this.progressShown = 0;
        setTimeout(() => {
            if (runId === this.activeMultimodalRun && !this.serverProgressReceived) {
                this.updateWebSocketProgress(0, 'Conectando...', 'connection');
            }
        }, 100);

        this.callingAI = true;
        this.awaitingMultimodalPreprocessing = true;
        const uploadStartedAt = Date.now();
        const canPreemptSlowImages = hasCompressibleImages(filesSubmitted);
        let lastLoadedBytes = 0;
        let lastProgressAt = uploadStartedAt;
        let lastTotalBytes = uploadBytes;
        let slowUploadTimer: any = null;
        const clearSlowUploadTimer = () => {
            if (slowUploadTimer) {
                clearInterval(slowUploadTimer);
                slowUploadTimer = null;
            }
        };
        const checkSlowImagePreemption = (loaded: number, total?: number): boolean => {
            if (runId !== this.activeMultimodalRun) {
                return false;
            }
            const now = Date.now();
            const totalBytes = total || lastTotalBytes || uploadBytes;
            const elapsedMs = now - uploadStartedAt;
            const stalledMs = now - lastProgressAt;
            const evaluation = evaluateSlowImageUpload({
                loadedBytes: loaded,
                totalBytes,
                elapsedMs,
                stalledMs,
                hasCompressible: canPreemptSlowImages
            });
            if (!evaluation.shouldPreempt) {
                return false;
            }
            clearSlowUploadTimer();
            this.preemptSlowMultimodalUpload(runId, {
                elapsedMs,
                loadedBytes: loaded,
                totalBytes,
                projectedSec: evaluation.projectedSec
            });
            return true;
        };
        // Comprobación periódica cada 2 s por si la subida se queda congelada en el
        // buffer TCP (p. ej. en GPRS) y el navegador deja de emitir UploadProgress.
        slowUploadTimer = setInterval(() => {
            if (!this.multimodalRequestSubscription || this.serverProgressReceived) {
                clearSlowUploadTimer();
                return;
            }
            checkSlowImagePreemption(lastLoadedBytes, lastTotalBytes);
        }, 2000);
        this.multimodalRequestSubscription =
            this.apiDx29ServerService.analyzeMultimodal(formData).subscribe(
            (event: HttpEvent<any>) => {
                if (runId !== this.activeMultimodalRun) {
                    clearSlowUploadTimer();
                    return;
                }
                if (event.type === HttpEventType.UploadProgress) {
                    if (event.loaded > lastLoadedBytes) {
                        lastLoadedBytes = event.loaded;
                        lastProgressAt = Date.now();
                    }
                    if (event.total) {
                        lastTotalBytes = event.total;
                    }
                    if (checkSlowImagePreemption(event.loaded, event.total)) {
                        return;
                    }
                    this.showUploadProgress(event.loaded, event.total);
                    return;
                }
                if (event.type !== HttpEventType.Response) {
                    return;
                }
                clearSlowUploadTimer();
                this.hideUploadProgress();
                const res = event.body;
                // El servidor solo confirma que ha aceptado los ficheros. El
                // resultado del preprocesado llega por el WebSocket.
                this.multimodalRequestSubscription = null;
                this.lastMultimodalCorrelationId = res?.correlationId || '';
            },
            (err: any) => {
                clearSlowUploadTimer();
                if (runId !== this.activeMultimodalRun) {
                    return;
                }
                this.multimodalRequestSubscription = null;
                this.awaitingMultimodalPreprocessing = false;
                this.setAllFileStatuses('error');
                if (this.webSocket) {
                    this.webSocket.close();
                    this.webSocket = null;
                }
                this.isWebSocketConnected = false;
                this.activeMultimodalRun += 1;
                if (isUploadConnectionFailure(err)) {
                    this.handleUploadConnectionFailure(err);
                    return;
                }
                this.handleAiError(err);
            }
        );
        this.multimodalRequestSubscription.add(clearSlowUploadTimer);
    }

    private preemptSlowMultimodalUpload(
        runId: number,
        metrics: { elapsedMs: number; loadedBytes: number; totalBytes: number; projectedSec: number }
    ): void {
        if (runId !== this.activeMultimodalRun) {
            return;
        }
        this.activeMultimodalRun += 1;
        this.multimodalRequestSubscription?.unsubscribe();
        this.multimodalRequestSubscription = null;
        this.awaitingMultimodalPreprocessing = false;
        this.setAllFileStatuses('error');
        if (this.webSocket) {
            this.webSocket.close();
            this.webSocket = null;
        }
        this.isWebSocketConnected = false;
        this.lauchEvent('Multimodal upload preempted - slow connection');
        this.insightsService.trackEvent('MultimodalUploadPreempted', {
            myuuid: this.myuuid,
            elapsedMs: metrics.elapsedMs,
            loadedBytes: metrics.loadedBytes,
            totalBytes: metrics.totalBytes,
            projectedSec: metrics.projectedSec
        });
        this.handleUploadConnectionFailure(null, true);
    }

    private handleUploadConnectionFailure(err: any, alreadyTracked: boolean = false) {
        this.callingAI = false;
        this.lastMultimodalCorrelationId = '';
        if (!alreadyTracked) {
            this.lauchEvent('Multimodal upload interrupted');
            this.insightsService.trackException(err);
        }

        const canCompress = hasCompressibleImages(this.selectedFiles);
        let html = this.translate.instant('generics.uploadInterrupted');
        if (canCompress) {
            html += `<br><br>${this.translate.instant('generics.uploadInterruptedCompressHint')}`;
        }

        Swal.close();
        Swal.fire({
            icon: 'info',
            html,
            showCancelButton: canCompress,
            showConfirmButton: true,
            confirmButtonText: canCompress
                ? this.translate.instant('generics.compressAndRetry')
                : 'OK',
            cancelButtonText: this.translate.instant('generics.Close'),
            allowOutsideClick: false
        }).then(async (result) => {
            if (!canCompress || !result.isConfirmed) {
                return;
            }
            const compressed = await compressImagesForRetry(this.selectedFiles);
            this.selectedFiles = compressed.files;
            this.fileProcessingStatuses.clear();
            this.selectedFiles.forEach((file) => {
                this.fileProcessingStatuses.set(this.getFileKey(file), 'pending');
            });
            this.lauchEvent('Multimodal retry with compressed images');
            this.insightsService.trackEvent('MultimodalUploadCompressedRetry', {
                myuuid: this.myuuid,
                compressedCount: compressed.compressedCount,
                savedBytes: compressed.savedBytes
            });
            this.analyzeMultimodal();
        });
    }

    private applyMultimodalPreprocessing(res: any) {
        if (!this.awaitingMultimodalPreprocessing) {
            return;
        }
        this.awaitingMultimodalPreprocessing = false;
        this.multimodalPreprocessingCompleted = true;
        this.lastMultimodalCorrelationId = res?.correlationId || '';
        this.applyFileProcessingResults(res);
        this.reportFailedDocuments(res.documents);
        this.notMedicalImageNames = (Array.isArray(res.imageRouting) ? res.imageRouting : [])
            .filter((image: { route?: string; name?: string }) =>
                image?.route === 'not_medical' && !!image.name
            )
            .map((image: { name: string }) => image.name);
        this.handledDiagnoseResponse(res, null);
        if(res.description && res.isImageOnly == false){
            this.resultAnonymized = res.description;
            this.copyResultAnonymized = res.description;
            this.medicalTextOriginal = this.copyResultAnonymized;
            this.medicalTextEng = this.copyResultAnonymized;
        }
        // uploadId es null si no se subió ninguna imagen. El servidor
        // decide en cada llamada qué imágenes de la subida van al modelo.
        this.currentUploadId = typeof res.uploadId === 'string' ? res.uploadId : null;
        this.currentImages = Array.isArray(res.images) ? res.images : [];
        this.filesAnalyzed = true;
    }

    onDragOver(event: DragEvent) {
        event.preventDefault();
        event.stopPropagation();
        this.isDragOver = true;
    }

    onDragLeave(event: DragEvent) {
        event.preventDefault();
        event.stopPropagation();
        this.isDragOver = false;
    }

    onDrop(event: DragEvent) {
        event.preventDefault();
        event.stopPropagation();
        this.isDragOver = false;

        if (this.callingAI) {
            return;
        }
        const files = event.dataTransfer?.files;
        if (files && files.length > 0) {
            const newFiles = Array.from(files) as File[];
            this.validateAndAddFiles(newFiles);
        }
    }

    triggerFileInput(fileInput: HTMLInputElement) {
        if (!this.callingAI) {
            fileInput.click();
        }
    }

     /**
     * Valida y añade archivos respetando límites de backend y formatos soportados por Azure Document Intelligence:
     * - Tamaño total máximo: 20 MB (documentos + imágenes)
     * - Máximo 5 imágenes y 5 documentos
     * - Formatos soportados: PDF, DOC, DOCX, XLS, XLSX, TXT, JPEG, PNG, WEBP
     * Evita duplicados por nombre y tamaño. Muestra avisos si hay descartes.
     */
     private validateAndAddFiles(newFiles: File[]): void {
        const MAX_TOTAL_BYTES = this.multimodalUploadLimits.maxTotalBytes;
        const MAX_DOCS = this.multimodalUploadLimits.maxDocuments;
        const MAX_IMAGES = this.multimodalUploadLimits.maxImages;

        // Estado actual usando las constantes de la clase
        const isSupportedImage = (f: File) => f.type && UndiagnosedPageComponent.SUPPORTED_IMAGE_TYPES.includes(f.type);
        const isSupportedDoc = (f: File) => f.type && UndiagnosedPageComponent.SUPPORTED_DOC_TYPES.includes(f.type);
        const currentImages = this.selectedFiles.filter(isSupportedImage).length;
        const currentDocs = this.selectedFiles.filter(isSupportedDoc).length;
        const currentTotalBytes = this.selectedFiles.reduce((acc, f) => acc + f.size, 0);

        let addedImages = 0;
        let addedDocs = 0;
        let addedBytes = 0;

        const rejected: { file: File; reason: 'limit_images' | 'limit_docs' | 'limit_total' | 'duplicate' | 'unsupported_format' | 'empty' }[] = [];
        const accepted: File[] = [];

        for (const file of newFiles) {
            // Evitar duplicados
            if (this.selectedFiles.some(f => f.name === file.name && f.size === file.size)) {
                rejected.push({ file, reason: 'duplicate' });
                continue;
            }

            // Un archivo de 0 bytes (una descarga que falló, un adjunto vacío) no tiene nada que analizar
            if (file.size === 0) {
                rejected.push({ file, reason: 'empty' });
                continue;
            }

            // Verificar formato soportado
            const isImage = isSupportedImage(file);
            const isDoc = isSupportedDoc(file);
            
            if (!isImage && !isDoc) {
                rejected.push({ file, reason: 'unsupported_format' });
                continue;
            }

            const nextImages = currentImages + addedImages + (isImage ? 1 : 0);
            const nextDocs = currentDocs + addedDocs + (isDoc ? 1 : 0);
            const nextTotal = currentTotalBytes + addedBytes + file.size;

            if (isImage && nextImages > MAX_IMAGES) {
                rejected.push({ file, reason: 'limit_images' });
                continue;
            }
            if (isDoc && nextDocs > MAX_DOCS) {
                rejected.push({ file, reason: 'limit_docs' });
                continue;
            }
            if (nextTotal > MAX_TOTAL_BYTES) {
                rejected.push({ file, reason: 'limit_total' });
                continue;
            }

            accepted.push(file);
            if (isImage) { addedImages++; } else { addedDocs++; }
            addedBytes += file.size;
        }

        if (accepted.length > 0) {
            this.selectedFiles.push(...accepted);
            accepted.forEach(file =>
                this.fileProcessingStatuses.set(this.getFileKey(file), 'pending')
            );
            this.invalidateAnalysis();
            this.lauchEvent(
                `Files added: ${addedDocs} document(s), ${addedImages} image(s)`
            );
        }

        if (rejected.length > 0) {
            // Construir mensaje breve para el usuario
            const overImages = rejected.filter(r => r.reason === 'limit_images').length;
            const overDocs = rejected.filter(r => r.reason === 'limit_docs').length;
            const overTotal = rejected.filter(r => r.reason === 'limit_total').length;
            const duplicates = rejected.filter(r => r.reason === 'duplicate').length;
            const unsupported = rejected.filter(r => r.reason === 'unsupported_format').length;
            const empty = rejected.filter(r => r.reason === 'empty').length;

            let html = '';
            if (overImages) {
                html += `• ${overImages} ${this.translate.instant('beta.files_limit_images')}<br/>`;
            }
            if (overDocs) {
                html += `• ${overDocs} ${this.translate.instant('beta.files_limit_docs')}<br/>`;
            }
            if (overTotal) {
                html += `• ${this.translate.instant('beta.files_limit_total')}<br/>`;
            }
            if (duplicates) {
                html += `• ${duplicates} ${this.translate.instant('beta.files_duplicates')}<br/>`;
            }
            if (unsupported) {
                html += `• ${unsupported} ${this.translate.instant('beta.files_unsupported_format')}<br/>`;
            }
            if (empty) {
                html += `• ${empty} ${this.translate.instant('beta.files_empty')}<br/>`;
            }

            Swal.fire({
                icon: 'warning',
                title: this.translate.instant('generics.Warning') || 'Aviso',
                html: html || this.translate.instant('generics.error try again'),
                showConfirmButton: true,
                allowOutsideClick: false
            });
        }
    }


    // Métodos para la nueva interfaz de botones
    getButtonText(): string {
        if (this.callingAI) {
            return this.translate.instant('generics.Processing');
        }
        
        if (this.selectedFiles.length > 0 && !this.filesAnalyzed) {
            return this.translate.instant('diagnosis.Analyze files and search');
        }
        
        return this.translate.instant('land.Search');
    }

    getButtonTitle(): string {
        if (this.callingAI) {
            return this.translate.instant('generics.Please wait');
        }
        
        if (!this.hasDiagnosticImages && this.medicalTextOriginal.length < 5) {
            return this.translate.instant('land.placeholderError');
        }
        
        if (this.selectedFiles.length > 0 && !this.filesAnalyzed) {
            return this.translate.instant('diagnosis.Analyze uploaded files and search for diagnoses');
        }
        
        return this.translate.instant('land.Search');
    }

    // Swal.close() returns focus to the (now removed) search button after its
    // close animation, so the heading focus has to land after it.
    private announceResults(count: number, moveFocus: boolean): void {
        if (!isPlatformBrowser(this.platformId)) return;
        this.a11yStatusMessage = '';
        if (this.a11yFocusTimeout) {
            clearTimeout(this.a11yFocusTimeout);
        }
        this.a11yFocusTimeout = setTimeout(() => {
            this.a11yFocusTimeout = null;
            this.a11yStatusMessage = this.translate.instant('a11y.Results ready', { count });
            if (moveFocus) {
                document.getElementById('results-title')?.focus();
            }
        }, 400);
    }

    /**
     * Verifica si está en modo europeo (EU)
     */
    isEuMode(): boolean {
        return this.brandingService.isEuMode();
    }

    

}