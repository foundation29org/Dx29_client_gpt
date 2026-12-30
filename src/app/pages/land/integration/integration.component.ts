import { Component, OnInit, ViewChild, TemplateRef, ChangeDetectionStrategy } from '@angular/core';
import { NgbModal, NgbModalRef } from '@ng-bootstrap/ng-bootstrap';

@Component({
    selector: 'app-integration',
    templateUrl: './integration.component.html',
    styleUrls: ['./integration.component.scss'],
    changeDetection: ChangeDetectionStrategy.Eager,
    standalone: false
})
export class IntegrationComponent implements OnInit {
  @ViewChild('sendMsgModal') sendMsgModal!: TemplateRef<any>;
  modalMode: 'clinicalData' | 'datasets' | 'subscribe' | 'contact' = 'contact';
  private modalRef!: NgbModalRef;

  constructor(private modalService: NgbModal) { }

  ngOnInit(): void {
  }

  openContactModal(): void {
    this.modalMode = 'contact';
    this.modalRef = this.modalService.open(this.sendMsgModal, { 
      size: 'lg',
      centered: true,
      backdrop: 'static',
      keyboard: false,
      ariaLabelledBy: 'integration-modal-title'
    });
  }

   getModalTitle(): string {
    return 'footer.Contact us';
  }

  closeModal(): void {
    if (this.modalRef) {
      this.modalRef.close();
    }
  }

}
