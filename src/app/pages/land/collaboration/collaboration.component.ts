import { Component, OnInit, ViewChild, TemplateRef, ChangeDetectionStrategy } from '@angular/core';
import { NgbModal, NgbModalRef } from '@ng-bootstrap/ng-bootstrap';
import { BrandingService } from 'app/shared/services/branding.service';

@Component({
    selector: 'app-collaboration',
    templateUrl: './collaboration.component.html',
    styleUrls: ['./collaboration.component.scss'],
    changeDetection: ChangeDetectionStrategy.Eager,
    standalone: false
})
export class CollaborationComponent implements OnInit {
  @ViewChild('sendMsgModal') sendMsgModal!: TemplateRef<any>;
  modalMode: 'clinicalData' | 'datasets' | 'subscribe' | 'contact' = 'contact';
  private modalRef!: NgbModalRef;

  constructor(
    public brandingService: BrandingService,
    private modalService: NgbModal
  ) { }

  ngOnInit(): void {
    // Inicialización del componente
  }

  openContactModal(): void {
    this.modalMode = 'contact';
    this.modalRef = this.modalService.open(this.sendMsgModal, { 
      size: 'lg',
      centered: true,
      backdrop: 'static',
      keyboard: false,
      ariaLabelledBy: 'collaboration-modal-title'
    });
  }

  closeModal(): void {
    if (this.modalRef) {
      this.modalRef.close();
    }
  }

  getModalTitle(): string {
    return 'footer.Contact us';
  }
}
