export type Json =
  | string
  | number
  | boolean
  | null
  | { [key: string]: Json | undefined }
  | Json[]

export type Database = {
  graphql_public: {
    Tables: {
      [_ in never]: never
    }
    Views: {
      [_ in never]: never
    }
    Functions: {
      graphql: {
        Args: {
          extensions?: Json
          operationName?: string
          query?: string
          variables?: Json
        }
        Returns: Json
      }
    }
    Enums: {
      [_ in never]: never
    }
    CompositeTypes: {
      [_ in never]: never
    }
  }
  public: {
    Tables: {
      callback_requests: {
        Row: {
          created_at: string
          customer_name: string | null
          customer_phone: string
          id: string
          notes: string | null
          reason: string
          requested_at: string
          resolved_at: string | null
          resolved_by: string | null
          restaurant_id: string
          sla_minutes: number
          voice_call_id: string | null
        }
        Insert: {
          created_at?: string
          customer_name?: string | null
          customer_phone: string
          id?: string
          notes?: string | null
          reason: string
          requested_at?: string
          resolved_at?: string | null
          resolved_by?: string | null
          restaurant_id: string
          sla_minutes: number
          voice_call_id?: string | null
        }
        Update: {
          created_at?: string
          customer_name?: string | null
          customer_phone?: string
          id?: string
          notes?: string | null
          reason?: string
          requested_at?: string
          resolved_at?: string | null
          resolved_by?: string | null
          restaurant_id?: string
          sla_minutes?: number
          voice_call_id?: string | null
        }
        Relationships: [
          {
            foreignKeyName: "callback_requests_resolved_by_fkey"
            columns: ["resolved_by"]
            isOneToOne: false
            referencedRelation: "staff"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "callback_requests_restaurant_id_fkey"
            columns: ["restaurant_id"]
            isOneToOne: false
            referencedRelation: "restaurants"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "callback_requests_voice_call_id_fkey"
            columns: ["voice_call_id"]
            isOneToOne: false
            referencedRelation: "voice_calls"
            referencedColumns: ["id"]
          },
        ]
      }
      carrier_deliveries: {
        Row: {
          actual_fee_cents: number | null
          created_at: string
          currency: string
          dasher_name: string | null
          dasher_phone: string | null
          dropoff_eta: string | null
          external_delivery_id: string
          id: string
          marked_up_fee_cents: number | null
          order_id: string
          pickup_eta: string | null
          provider: Database["public"]["Enums"]["carrier_provider"]
          raw_payload: Json | null
          status: string
          tip_cents: number | null
          tracking_url: string | null
          updated_at: string
        }
        Insert: {
          actual_fee_cents?: number | null
          created_at?: string
          currency?: string
          dasher_name?: string | null
          dasher_phone?: string | null
          dropoff_eta?: string | null
          external_delivery_id: string
          id?: string
          marked_up_fee_cents?: number | null
          order_id: string
          pickup_eta?: string | null
          provider: Database["public"]["Enums"]["carrier_provider"]
          raw_payload?: Json | null
          status: string
          tip_cents?: number | null
          tracking_url?: string | null
          updated_at?: string
        }
        Update: {
          actual_fee_cents?: number | null
          created_at?: string
          currency?: string
          dasher_name?: string | null
          dasher_phone?: string | null
          dropoff_eta?: string | null
          external_delivery_id?: string
          id?: string
          marked_up_fee_cents?: number | null
          order_id?: string
          pickup_eta?: string | null
          provider?: Database["public"]["Enums"]["carrier_provider"]
          raw_payload?: Json | null
          status?: string
          tip_cents?: number | null
          tracking_url?: string | null
          updated_at?: string
        }
        Relationships: [
          {
            foreignKeyName: "carrier_deliveries_order_id_fkey"
            columns: ["order_id"]
            isOneToOne: false
            referencedRelation: "orders"
            referencedColumns: ["id"]
          },
        ]
      }
      carrier_webhook_events: {
        Row: {
          event_at: string
          event_name: string
          external_delivery_id: string
          id: number
          payload: Json
          provider: Database["public"]["Enums"]["carrier_provider"]
          received_at: string
        }
        Insert: {
          event_at: string
          event_name: string
          external_delivery_id: string
          id?: number
          payload: Json
          provider: Database["public"]["Enums"]["carrier_provider"]
          received_at?: string
        }
        Update: {
          event_at?: string
          event_name?: string
          external_delivery_id?: string
          id?: number
          payload?: Json
          provider?: Database["public"]["Enums"]["carrier_provider"]
          received_at?: string
        }
        Relationships: []
      }
      cron_state: {
        Row: {
          key: string
          updated_at: string
          value: Json
        }
        Insert: {
          key: string
          updated_at?: string
          value: Json
        }
        Update: {
          key?: string
          updated_at?: string
          value?: Json
        }
        Relationships: []
      }
      customers: {
        Row: {
          created_at: string
          email: string | null
          first_seen_at: string
          id: string
          last_seen_at: string
          marketing_consent_at: string | null
          marketing_sms_consent: boolean
          name: string | null
          notes: string | null
          phone: string
          restaurant_id: string
          total_orders: number
          total_spent_cents: number
          updated_at: string
        }
        Insert: {
          created_at?: string
          email?: string | null
          first_seen_at?: string
          id?: string
          last_seen_at?: string
          marketing_consent_at?: string | null
          marketing_sms_consent?: boolean
          name?: string | null
          notes?: string | null
          phone: string
          restaurant_id: string
          total_orders?: number
          total_spent_cents?: number
          updated_at?: string
        }
        Update: {
          created_at?: string
          email?: string | null
          first_seen_at?: string
          id?: string
          last_seen_at?: string
          marketing_consent_at?: string | null
          marketing_sms_consent?: boolean
          name?: string | null
          notes?: string | null
          phone?: string
          restaurant_id?: string
          total_orders?: number
          total_spent_cents?: number
          updated_at?: string
        }
        Relationships: [
          {
            foreignKeyName: "customers_restaurant_id_fkey"
            columns: ["restaurant_id"]
            isOneToOne: false
            referencedRelation: "restaurants"
            referencedColumns: ["id"]
          },
        ]
      }
      dining_tables: {
        Row: {
          capacity: number
          created_at: string
          duration_minutes: number
          id: string
          is_active: boolean
          label: string
          location_id: string
          restaurant_id: string
          tags: string[]
          updated_at: string
        }
        Insert: {
          capacity: number
          created_at?: string
          duration_minutes?: number
          id?: string
          is_active?: boolean
          label: string
          location_id: string
          restaurant_id: string
          tags?: string[]
          updated_at?: string
        }
        Update: {
          capacity?: number
          created_at?: string
          duration_minutes?: number
          id?: string
          is_active?: boolean
          label?: string
          location_id?: string
          restaurant_id?: string
          tags?: string[]
          updated_at?: string
        }
        Relationships: [
          {
            foreignKeyName: "dining_tables_location_id_fkey"
            columns: ["location_id"]
            isOneToOne: false
            referencedRelation: "locations"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "dining_tables_restaurant_id_fkey"
            columns: ["restaurant_id"]
            isOneToOne: false
            referencedRelation: "restaurants"
            referencedColumns: ["id"]
          },
        ]
      }
      knowledge_chunks: {
        Row: {
          chunk_index: number
          content: string
          created_at: string
          embedding: string
          id: string
          restaurant_id: string
          source_id: string
          token_count: number | null
        }
        Insert: {
          chunk_index: number
          content: string
          created_at?: string
          embedding: string
          id?: string
          restaurant_id: string
          source_id: string
          token_count?: number | null
        }
        Update: {
          chunk_index?: number
          content?: string
          created_at?: string
          embedding?: string
          id?: string
          restaurant_id?: string
          source_id?: string
          token_count?: number | null
        }
        Relationships: [
          {
            foreignKeyName: "knowledge_chunks_restaurant_id_fkey"
            columns: ["restaurant_id"]
            isOneToOne: false
            referencedRelation: "restaurants"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "knowledge_chunks_source_id_fkey"
            columns: ["source_id"]
            isOneToOne: false
            referencedRelation: "knowledge_sources"
            referencedColumns: ["id"]
          },
        ]
      }
      knowledge_queries: {
        Row: {
          category_hint: string | null
          created_at: string
          id: string
          question: string
          restaurant_id: string
          result_count: number
          top_category: string | null
          top_similarity: number | null
          top_source_id: string | null
          voice_call_id: string | null
          was_empty: boolean
        }
        Insert: {
          category_hint?: string | null
          created_at?: string
          id?: string
          question: string
          restaurant_id: string
          result_count: number
          top_category?: string | null
          top_similarity?: number | null
          top_source_id?: string | null
          voice_call_id?: string | null
          was_empty: boolean
        }
        Update: {
          category_hint?: string | null
          created_at?: string
          id?: string
          question?: string
          restaurant_id?: string
          result_count?: number
          top_category?: string | null
          top_similarity?: number | null
          top_source_id?: string | null
          voice_call_id?: string | null
          was_empty?: boolean
        }
        Relationships: [
          {
            foreignKeyName: "knowledge_queries_restaurant_id_fkey"
            columns: ["restaurant_id"]
            isOneToOne: false
            referencedRelation: "restaurants"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "knowledge_queries_top_source_id_fkey"
            columns: ["top_source_id"]
            isOneToOne: false
            referencedRelation: "knowledge_sources"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "knowledge_queries_voice_call_id_fkey"
            columns: ["voice_call_id"]
            isOneToOne: false
            referencedRelation: "voice_calls"
            referencedColumns: ["id"]
          },
        ]
      }
      knowledge_sources: {
        Row: {
          body: string
          category: Database["public"]["Enums"]["knowledge_source_category"]
          created_at: string
          id: string
          index_error: string | null
          index_status: Database["public"]["Enums"]["knowledge_index_status"]
          indexed_at: string | null
          is_active: boolean
          menu_item_id: string | null
          restaurant_id: string
          title: string
          updated_at: string
        }
        Insert: {
          body: string
          category?: Database["public"]["Enums"]["knowledge_source_category"]
          created_at?: string
          id?: string
          index_error?: string | null
          index_status?: Database["public"]["Enums"]["knowledge_index_status"]
          indexed_at?: string | null
          is_active?: boolean
          menu_item_id?: string | null
          restaurant_id: string
          title: string
          updated_at?: string
        }
        Update: {
          body?: string
          category?: Database["public"]["Enums"]["knowledge_source_category"]
          created_at?: string
          id?: string
          index_error?: string | null
          index_status?: Database["public"]["Enums"]["knowledge_index_status"]
          indexed_at?: string | null
          is_active?: boolean
          menu_item_id?: string | null
          restaurant_id?: string
          title?: string
          updated_at?: string
        }
        Relationships: [
          {
            foreignKeyName: "knowledge_sources_menu_item_id_fkey"
            columns: ["menu_item_id"]
            isOneToOne: false
            referencedRelation: "menu_items"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "knowledge_sources_restaurant_id_fkey"
            columns: ["restaurant_id"]
            isOneToOne: false
            referencedRelation: "restaurants"
            referencedColumns: ["id"]
          },
        ]
      }
      locations: {
        Row: {
          address_line1: string | null
          address_line2: string | null
          city: string | null
          country: string
          created_at: string
          delivery_enabled: boolean
          delivery_fee_cents: number
          delivery_minimum_cents: number
          delivery_radius_miles: number | null
          id: string
          is_active: boolean
          is_primary: boolean
          latitude: number | null
          longitude: number | null
          name: string
          postal_code: string | null
          restaurant_id: string
          state: string | null
          stripe_terminal_location_id: string | null
          tax_rate_bps: number
          updated_at: string
        }
        Insert: {
          address_line1?: string | null
          address_line2?: string | null
          city?: string | null
          country?: string
          created_at?: string
          delivery_enabled?: boolean
          delivery_fee_cents?: number
          delivery_minimum_cents?: number
          delivery_radius_miles?: number | null
          id?: string
          is_active?: boolean
          is_primary?: boolean
          latitude?: number | null
          longitude?: number | null
          name: string
          postal_code?: string | null
          restaurant_id: string
          state?: string | null
          stripe_terminal_location_id?: string | null
          tax_rate_bps?: number
          updated_at?: string
        }
        Update: {
          address_line1?: string | null
          address_line2?: string | null
          city?: string | null
          country?: string
          created_at?: string
          delivery_enabled?: boolean
          delivery_fee_cents?: number
          delivery_minimum_cents?: number
          delivery_radius_miles?: number | null
          id?: string
          is_active?: boolean
          is_primary?: boolean
          latitude?: number | null
          longitude?: number | null
          name?: string
          postal_code?: string | null
          restaurant_id?: string
          state?: string | null
          stripe_terminal_location_id?: string | null
          tax_rate_bps?: number
          updated_at?: string
        }
        Relationships: [
          {
            foreignKeyName: "locations_restaurant_id_fkey"
            columns: ["restaurant_id"]
            isOneToOne: false
            referencedRelation: "restaurants"
            referencedColumns: ["id"]
          },
        ]
      }
      menu_categories: {
        Row: {
          created_at: string
          description: string | null
          id: string
          is_active: boolean
          name: string
          restaurant_id: string
          serving_end_time: string | null
          serving_start_time: string | null
          sort_order: number
          updated_at: string
        }
        Insert: {
          created_at?: string
          description?: string | null
          id?: string
          is_active?: boolean
          name: string
          restaurant_id: string
          serving_end_time?: string | null
          serving_start_time?: string | null
          sort_order?: number
          updated_at?: string
        }
        Update: {
          created_at?: string
          description?: string | null
          id?: string
          is_active?: boolean
          name?: string
          restaurant_id?: string
          serving_end_time?: string | null
          serving_start_time?: string | null
          sort_order?: number
          updated_at?: string
        }
        Relationships: [
          {
            foreignKeyName: "menu_categories_restaurant_id_fkey"
            columns: ["restaurant_id"]
            isOneToOne: false
            referencedRelation: "restaurants"
            referencedColumns: ["id"]
          },
        ]
      }
      menu_items: {
        Row: {
          base_price_cents: number
          category_id: string
          created_at: string
          delivery_eligible: boolean
          description: string | null
          dine_in_eligible: boolean
          id: string
          image_url: string | null
          is_active: boolean
          is_alcohol: boolean
          is_available: boolean
          name: string
          pickup_eligible: boolean
          restaurant_id: string
          sort_order: number
          special_price_cents: number | null
          spoken_name: string | null
          station: Database["public"]["Enums"]["kds_station"]
          updated_at: string
        }
        Insert: {
          base_price_cents: number
          category_id: string
          created_at?: string
          delivery_eligible?: boolean
          description?: string | null
          dine_in_eligible?: boolean
          id?: string
          image_url?: string | null
          is_active?: boolean
          is_alcohol?: boolean
          is_available?: boolean
          name: string
          pickup_eligible?: boolean
          restaurant_id: string
          sort_order?: number
          special_price_cents?: number | null
          spoken_name?: string | null
          station?: Database["public"]["Enums"]["kds_station"]
          updated_at?: string
        }
        Update: {
          base_price_cents?: number
          category_id?: string
          created_at?: string
          delivery_eligible?: boolean
          description?: string | null
          dine_in_eligible?: boolean
          id?: string
          image_url?: string | null
          is_active?: boolean
          is_alcohol?: boolean
          is_available?: boolean
          name?: string
          pickup_eligible?: boolean
          restaurant_id?: string
          sort_order?: number
          special_price_cents?: number | null
          spoken_name?: string | null
          station?: Database["public"]["Enums"]["kds_station"]
          updated_at?: string
        }
        Relationships: [
          {
            foreignKeyName: "menu_items_category_id_fkey"
            columns: ["category_id"]
            isOneToOne: false
            referencedRelation: "menu_categories"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "menu_items_restaurant_id_fkey"
            columns: ["restaurant_id"]
            isOneToOne: false
            referencedRelation: "restaurants"
            referencedColumns: ["id"]
          },
        ]
      }
      modifier_groups: {
        Row: {
          created_at: string
          description: string | null
          id: string
          is_active: boolean
          is_required: boolean
          max_selections: number
          menu_item_id: string
          min_selections: number
          name: string
          restaurant_id: string
          sort_order: number
          updated_at: string
        }
        Insert: {
          created_at?: string
          description?: string | null
          id?: string
          is_active?: boolean
          is_required?: boolean
          max_selections?: number
          menu_item_id: string
          min_selections?: number
          name: string
          restaurant_id: string
          sort_order?: number
          updated_at?: string
        }
        Update: {
          created_at?: string
          description?: string | null
          id?: string
          is_active?: boolean
          is_required?: boolean
          max_selections?: number
          menu_item_id?: string
          min_selections?: number
          name?: string
          restaurant_id?: string
          sort_order?: number
          updated_at?: string
        }
        Relationships: [
          {
            foreignKeyName: "modifier_groups_menu_item_id_fkey"
            columns: ["menu_item_id"]
            isOneToOne: false
            referencedRelation: "menu_items"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "modifier_groups_restaurant_id_fkey"
            columns: ["restaurant_id"]
            isOneToOne: false
            referencedRelation: "restaurants"
            referencedColumns: ["id"]
          },
        ]
      }
      modifier_options: {
        Row: {
          created_at: string
          id: string
          is_active: boolean
          is_available: boolean
          is_default: boolean
          modifier_group_id: string
          name: string
          price_delta_cents: number
          restaurant_id: string
          sort_order: number
          updated_at: string
        }
        Insert: {
          created_at?: string
          id?: string
          is_active?: boolean
          is_available?: boolean
          is_default?: boolean
          modifier_group_id: string
          name: string
          price_delta_cents?: number
          restaurant_id: string
          sort_order?: number
          updated_at?: string
        }
        Update: {
          created_at?: string
          id?: string
          is_active?: boolean
          is_available?: boolean
          is_default?: boolean
          modifier_group_id?: string
          name?: string
          price_delta_cents?: number
          restaurant_id?: string
          sort_order?: number
          updated_at?: string
        }
        Relationships: [
          {
            foreignKeyName: "modifier_options_modifier_group_id_fkey"
            columns: ["modifier_group_id"]
            isOneToOne: false
            referencedRelation: "modifier_groups"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "modifier_options_restaurant_id_fkey"
            columns: ["restaurant_id"]
            isOneToOne: false
            referencedRelation: "restaurants"
            referencedColumns: ["id"]
          },
        ]
      }
      operating_hours: {
        Row: {
          close_time: string
          created_at: string
          day_of_week: number
          id: string
          is_closed: boolean
          location_id: string
          open_time: string
          restaurant_id: string
          updated_at: string
        }
        Insert: {
          close_time: string
          created_at?: string
          day_of_week: number
          id?: string
          is_closed?: boolean
          location_id: string
          open_time: string
          restaurant_id: string
          updated_at?: string
        }
        Update: {
          close_time?: string
          created_at?: string
          day_of_week?: number
          id?: string
          is_closed?: boolean
          location_id?: string
          open_time?: string
          restaurant_id?: string
          updated_at?: string
        }
        Relationships: [
          {
            foreignKeyName: "operating_hours_location_id_fkey"
            columns: ["location_id"]
            isOneToOne: false
            referencedRelation: "locations"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "operating_hours_restaurant_id_fkey"
            columns: ["restaurant_id"]
            isOneToOne: false
            referencedRelation: "restaurants"
            referencedColumns: ["id"]
          },
        ]
      }
      order_item_modifiers: {
        Row: {
          created_at: string
          group_name: string
          id: string
          modifier_group_id: string | null
          modifier_option_id: string | null
          option_name: string
          order_item_id: string
          price_delta_cents: number
          restaurant_id: string
        }
        Insert: {
          created_at?: string
          group_name: string
          id?: string
          modifier_group_id?: string | null
          modifier_option_id?: string | null
          option_name: string
          order_item_id: string
          price_delta_cents?: number
          restaurant_id: string
        }
        Update: {
          created_at?: string
          group_name?: string
          id?: string
          modifier_group_id?: string | null
          modifier_option_id?: string | null
          option_name?: string
          order_item_id?: string
          price_delta_cents?: number
          restaurant_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "order_item_modifiers_modifier_group_id_fkey"
            columns: ["modifier_group_id"]
            isOneToOne: false
            referencedRelation: "modifier_groups"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "order_item_modifiers_modifier_option_id_fkey"
            columns: ["modifier_option_id"]
            isOneToOne: false
            referencedRelation: "modifier_options"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "order_item_modifiers_order_item_id_fkey"
            columns: ["order_item_id"]
            isOneToOne: false
            referencedRelation: "order_items"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "order_item_modifiers_restaurant_id_fkey"
            columns: ["restaurant_id"]
            isOneToOne: false
            referencedRelation: "restaurants"
            referencedColumns: ["id"]
          },
        ]
      }
      order_items: {
        Row: {
          base_price_cents: number
          completed_at: string | null
          created_at: string
          id: string
          is_alcohol: boolean
          line_total_cents: number
          menu_item_id: string | null
          name: string
          notes: string | null
          order_id: string
          prep_started_at: string | null
          quantity: number
          ready_at: string | null
          restaurant_id: string
          sort_order: number
          station: Database["public"]["Enums"]["kds_station"]
          station_status: string
          updated_at: string
        }
        Insert: {
          base_price_cents: number
          completed_at?: string | null
          created_at?: string
          id?: string
          is_alcohol?: boolean
          line_total_cents: number
          menu_item_id?: string | null
          name: string
          notes?: string | null
          order_id: string
          prep_started_at?: string | null
          quantity?: number
          ready_at?: string | null
          restaurant_id: string
          sort_order?: number
          station?: Database["public"]["Enums"]["kds_station"]
          station_status?: string
          updated_at?: string
        }
        Update: {
          base_price_cents?: number
          completed_at?: string | null
          created_at?: string
          id?: string
          is_alcohol?: boolean
          line_total_cents?: number
          menu_item_id?: string | null
          name?: string
          notes?: string | null
          order_id?: string
          prep_started_at?: string | null
          quantity?: number
          ready_at?: string | null
          restaurant_id?: string
          sort_order?: number
          station?: Database["public"]["Enums"]["kds_station"]
          station_status?: string
          updated_at?: string
        }
        Relationships: [
          {
            foreignKeyName: "order_items_menu_item_id_fkey"
            columns: ["menu_item_id"]
            isOneToOne: false
            referencedRelation: "menu_items"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "order_items_order_id_fkey"
            columns: ["order_id"]
            isOneToOne: false
            referencedRelation: "orders"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "order_items_restaurant_id_fkey"
            columns: ["restaurant_id"]
            isOneToOne: false
            referencedRelation: "restaurants"
            referencedColumns: ["id"]
          },
        ]
      }
      orders: {
        Row: {
          cancellation_reason: string | null
          cancelled_at: string | null
          carrier_tip_cents: number | null
          completed_at: string | null
          created_at: string
          created_by_staff_id: string | null
          customer_id: string | null
          customer_name: string | null
          customer_phone: string | null
          delivery_address_line1: string | null
          delivery_address_line2: string | null
          delivery_city: string | null
          delivery_fee_cents: number
          delivery_instructions: string | null
          delivery_postal_code: string | null
          delivery_state: string | null
          dine_in_arrive_at: string | null
          discount_bps: number
          discount_cents: number
          discount_note: string | null
          discount_type: Database["public"]["Enums"]["discount_type"]
          fulfillment: Database["public"]["Enums"]["fulfillment_type"]
          id: string
          location_id: string
          notes: string | null
          order_number: number
          paid_at: string | null
          payment_method: Database["public"]["Enums"]["payment_method"]
          payment_short_code: string | null
          preparing_at: string | null
          ready_at: string | null
          requested_for: string | null
          restaurant_id: string
          source: string
          status: Database["public"]["Enums"]["order_status"]
          stripe_checkout_session_id: string | null
          stripe_payment_intent_id: string | null
          stripe_payment_link_id: string | null
          stripe_payment_url: string | null
          subtotal_cents: number
          table_number: string | null
          target_serve_time: string | null
          tax_cents: number
          terminal_reader_id: string | null
          tip_cents: number
          total_cents: number
          updated_at: string
          vapi_call_id: string | null
        }
        Insert: {
          cancellation_reason?: string | null
          cancelled_at?: string | null
          carrier_tip_cents?: number | null
          completed_at?: string | null
          created_at?: string
          created_by_staff_id?: string | null
          customer_id?: string | null
          customer_name?: string | null
          customer_phone?: string | null
          delivery_address_line1?: string | null
          delivery_address_line2?: string | null
          delivery_city?: string | null
          delivery_fee_cents?: number
          delivery_instructions?: string | null
          delivery_postal_code?: string | null
          delivery_state?: string | null
          dine_in_arrive_at?: string | null
          discount_bps?: number
          discount_cents?: number
          discount_note?: string | null
          discount_type?: Database["public"]["Enums"]["discount_type"]
          fulfillment: Database["public"]["Enums"]["fulfillment_type"]
          id?: string
          location_id: string
          notes?: string | null
          order_number: number
          paid_at?: string | null
          payment_method?: Database["public"]["Enums"]["payment_method"]
          payment_short_code?: string | null
          preparing_at?: string | null
          ready_at?: string | null
          requested_for?: string | null
          restaurant_id: string
          source?: string
          status?: Database["public"]["Enums"]["order_status"]
          stripe_checkout_session_id?: string | null
          stripe_payment_intent_id?: string | null
          stripe_payment_link_id?: string | null
          stripe_payment_url?: string | null
          subtotal_cents?: number
          table_number?: string | null
          target_serve_time?: string | null
          tax_cents?: number
          terminal_reader_id?: string | null
          tip_cents?: number
          total_cents?: number
          updated_at?: string
          vapi_call_id?: string | null
        }
        Update: {
          cancellation_reason?: string | null
          cancelled_at?: string | null
          carrier_tip_cents?: number | null
          completed_at?: string | null
          created_at?: string
          created_by_staff_id?: string | null
          customer_id?: string | null
          customer_name?: string | null
          customer_phone?: string | null
          delivery_address_line1?: string | null
          delivery_address_line2?: string | null
          delivery_city?: string | null
          delivery_fee_cents?: number
          delivery_instructions?: string | null
          delivery_postal_code?: string | null
          delivery_state?: string | null
          dine_in_arrive_at?: string | null
          discount_bps?: number
          discount_cents?: number
          discount_note?: string | null
          discount_type?: Database["public"]["Enums"]["discount_type"]
          fulfillment?: Database["public"]["Enums"]["fulfillment_type"]
          id?: string
          location_id?: string
          notes?: string | null
          order_number?: number
          paid_at?: string | null
          payment_method?: Database["public"]["Enums"]["payment_method"]
          payment_short_code?: string | null
          preparing_at?: string | null
          ready_at?: string | null
          requested_for?: string | null
          restaurant_id?: string
          source?: string
          status?: Database["public"]["Enums"]["order_status"]
          stripe_checkout_session_id?: string | null
          stripe_payment_intent_id?: string | null
          stripe_payment_link_id?: string | null
          stripe_payment_url?: string | null
          subtotal_cents?: number
          table_number?: string | null
          target_serve_time?: string | null
          tax_cents?: number
          terminal_reader_id?: string | null
          tip_cents?: number
          total_cents?: number
          updated_at?: string
          vapi_call_id?: string | null
        }
        Relationships: [
          {
            foreignKeyName: "orders_created_by_staff_id_fkey"
            columns: ["created_by_staff_id"]
            isOneToOne: false
            referencedRelation: "staff"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "orders_customer_id_fkey"
            columns: ["customer_id"]
            isOneToOne: false
            referencedRelation: "customers"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "orders_location_id_fkey"
            columns: ["location_id"]
            isOneToOne: false
            referencedRelation: "locations"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "orders_restaurant_id_fkey"
            columns: ["restaurant_id"]
            isOneToOne: false
            referencedRelation: "restaurants"
            referencedColumns: ["id"]
          },
        ]
      }
      payment_events: {
        Row: {
          amount_cents: number | null
          created_at: string
          id: string
          kind: Database["public"]["Enums"]["payment_event_kind"]
          order_id: string | null
          raw_payload: Json
          refund_reason_code: string | null
          restaurant_id: string
          stripe_event_id: string | null
          stripe_event_type: string | null
          stripe_payment_intent_id: string | null
        }
        Insert: {
          amount_cents?: number | null
          created_at?: string
          id?: string
          kind?: Database["public"]["Enums"]["payment_event_kind"]
          order_id?: string | null
          raw_payload: Json
          refund_reason_code?: string | null
          restaurant_id: string
          stripe_event_id?: string | null
          stripe_event_type?: string | null
          stripe_payment_intent_id?: string | null
        }
        Update: {
          amount_cents?: number | null
          created_at?: string
          id?: string
          kind?: Database["public"]["Enums"]["payment_event_kind"]
          order_id?: string | null
          raw_payload?: Json
          refund_reason_code?: string | null
          restaurant_id?: string
          stripe_event_id?: string | null
          stripe_event_type?: string | null
          stripe_payment_intent_id?: string | null
        }
        Relationships: [
          {
            foreignKeyName: "payment_events_order_id_fkey"
            columns: ["order_id"]
            isOneToOne: false
            referencedRelation: "orders"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "payment_events_restaurant_id_fkey"
            columns: ["restaurant_id"]
            isOneToOne: false
            referencedRelation: "restaurants"
            referencedColumns: ["id"]
          },
        ]
      }
      payment_short_codes_reserved: {
        Row: {
          code: string
          created_at: string
        }
        Insert: {
          code: string
          created_at?: string
        }
        Update: {
          code?: string
          created_at?: string
        }
        Relationships: []
      }
      platform_admins: {
        Row: {
          created_at: string
          created_by: string | null
          user_id: string
        }
        Insert: {
          created_at?: string
          created_by?: string | null
          user_id: string
        }
        Update: {
          created_at?: string
          created_by?: string | null
          user_id?: string
        }
        Relationships: []
      }
      reservation_rules: {
        Row: {
          created_at: string
          default_duration_minutes: number
          id: string
          location_id: string
          max_covers_per_slot: number | null
          max_lead_time_days: number
          max_party_size: number
          min_lead_time_minutes: number
          reminder_hours_before: number
          reservations_enabled: boolean
          restaurant_id: string
          slot_interval_minutes: number
          updated_at: string
        }
        Insert: {
          created_at?: string
          default_duration_minutes?: number
          id?: string
          location_id: string
          max_covers_per_slot?: number | null
          max_lead_time_days?: number
          max_party_size?: number
          min_lead_time_minutes?: number
          reminder_hours_before?: number
          reservations_enabled?: boolean
          restaurant_id: string
          slot_interval_minutes?: number
          updated_at?: string
        }
        Update: {
          created_at?: string
          default_duration_minutes?: number
          id?: string
          location_id?: string
          max_covers_per_slot?: number | null
          max_lead_time_days?: number
          max_party_size?: number
          min_lead_time_minutes?: number
          reminder_hours_before?: number
          reservations_enabled?: boolean
          restaurant_id?: string
          slot_interval_minutes?: number
          updated_at?: string
        }
        Relationships: [
          {
            foreignKeyName: "reservation_rules_location_id_fkey"
            columns: ["location_id"]
            isOneToOne: true
            referencedRelation: "locations"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "reservation_rules_restaurant_id_fkey"
            columns: ["restaurant_id"]
            isOneToOne: false
            referencedRelation: "restaurants"
            referencedColumns: ["id"]
          },
        ]
      }
      reservations: {
        Row: {
          cancelled_at: string | null
          completed_at: string | null
          created_at: string
          customer_id: string | null
          customer_name: string | null
          customer_phone: string | null
          duration_minutes: number
          id: string
          location_id: string
          party_size: number
          reminded_at: string | null
          requested_for: string
          restaurant_id: string
          seated_at: string | null
          seating_preference: string | null
          special_requests: string | null
          status: Database["public"]["Enums"]["reservation_status"]
          table_id: string | null
          updated_at: string
          vapi_call_id: string | null
        }
        Insert: {
          cancelled_at?: string | null
          completed_at?: string | null
          created_at?: string
          customer_id?: string | null
          customer_name?: string | null
          customer_phone?: string | null
          duration_minutes: number
          id?: string
          location_id: string
          party_size: number
          reminded_at?: string | null
          requested_for: string
          restaurant_id: string
          seated_at?: string | null
          seating_preference?: string | null
          special_requests?: string | null
          status?: Database["public"]["Enums"]["reservation_status"]
          table_id?: string | null
          updated_at?: string
          vapi_call_id?: string | null
        }
        Update: {
          cancelled_at?: string | null
          completed_at?: string | null
          created_at?: string
          customer_id?: string | null
          customer_name?: string | null
          customer_phone?: string | null
          duration_minutes?: number
          id?: string
          location_id?: string
          party_size?: number
          reminded_at?: string | null
          requested_for?: string
          restaurant_id?: string
          seated_at?: string | null
          seating_preference?: string | null
          special_requests?: string | null
          status?: Database["public"]["Enums"]["reservation_status"]
          table_id?: string | null
          updated_at?: string
          vapi_call_id?: string | null
        }
        Relationships: [
          {
            foreignKeyName: "reservations_customer_id_fkey"
            columns: ["customer_id"]
            isOneToOne: false
            referencedRelation: "customers"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "reservations_location_id_fkey"
            columns: ["location_id"]
            isOneToOne: false
            referencedRelation: "locations"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "reservations_restaurant_id_fkey"
            columns: ["restaurant_id"]
            isOneToOne: false
            referencedRelation: "restaurants"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "reservations_table_id_fkey"
            columns: ["table_id"]
            isOneToOne: false
            referencedRelation: "dining_tables"
            referencedColumns: ["id"]
          },
        ]
      }
      restaurant_entitlement_overrides: {
        Row: {
          created_at: string
          enabled: boolean
          feature_key: string
          restaurant_id: string
          updated_at: string
          updated_by: string | null
        }
        Insert: {
          created_at?: string
          enabled: boolean
          feature_key: string
          restaurant_id: string
          updated_at?: string
          updated_by?: string | null
        }
        Update: {
          created_at?: string
          enabled?: boolean
          feature_key?: string
          restaurant_id?: string
          updated_at?: string
          updated_by?: string | null
        }
        Relationships: [
          {
            foreignKeyName: "restaurant_entitlement_overrides_restaurant_id_fkey"
            columns: ["restaurant_id"]
            isOneToOne: false
            referencedRelation: "restaurants"
            referencedColumns: ["id"]
          },
        ]
      }
      restaurant_order_counters: {
        Row: {
          created_at: string
          next_order_number: number
          restaurant_id: string
          updated_at: string
        }
        Insert: {
          created_at?: string
          next_order_number?: number
          restaurant_id: string
          updated_at?: string
        }
        Update: {
          created_at?: string
          next_order_number?: number
          restaurant_id?: string
          updated_at?: string
        }
        Relationships: [
          {
            foreignKeyName: "restaurant_order_counters_restaurant_id_fkey"
            columns: ["restaurant_id"]
            isOneToOne: true
            referencedRelation: "restaurants"
            referencedColumns: ["id"]
          },
        ]
      }
      restaurants: {
        Row: {
          alcohol_enabled: boolean
          announce_specials_in_greeting: boolean
          beverage_console_enabled: boolean
          callback_sla_minutes: number
          carrier_markup_bps: number
          created_at: string
          demo_orders_hidden_before: string | null
          display_name: string | null
          font: string | null
          id: string
          is_active: boolean
          knowledge_threshold_about: number | null
          knowledge_threshold_catering: number | null
          knowledge_threshold_dietary: number | null
          knowledge_threshold_faq: number | null
          knowledge_threshold_location: number | null
          knowledge_threshold_menu_detail: number | null
          knowledge_threshold_other: number | null
          knowledge_threshold_parking: number | null
          logo_url: string | null
          name: string
          phone_number: string | null
          primary_color: string | null
          secondary_color: string | null
          slug: string
          sms_from_number: string | null
          sms_status_updates: boolean
          stripe_account_id: string | null
          stripe_onboarding_complete: boolean
          tagline: string | null
          tap_to_pay_enabled: boolean
          tier: Database["public"]["Enums"]["restaurant_tier"]
          timezone: string
          trial_ends_at: string | null
          updated_at: string
          voice_agent_closed_greeting: string | null
          voice_agent_greeting: string | null
          voice_agent_name: string | null
          voice_agent_tone: string
          voice_discount_enabled: boolean
          voice_discount_senior_bps: number | null
          voice_discount_veterans_bps: number | null
          voice_id: string | null
          website_url: string | null
        }
        Insert: {
          alcohol_enabled?: boolean
          announce_specials_in_greeting?: boolean
          beverage_console_enabled?: boolean
          callback_sla_minutes?: number
          carrier_markup_bps?: number
          created_at?: string
          demo_orders_hidden_before?: string | null
          display_name?: string | null
          font?: string | null
          id?: string
          is_active?: boolean
          knowledge_threshold_about?: number | null
          knowledge_threshold_catering?: number | null
          knowledge_threshold_dietary?: number | null
          knowledge_threshold_faq?: number | null
          knowledge_threshold_location?: number | null
          knowledge_threshold_menu_detail?: number | null
          knowledge_threshold_other?: number | null
          knowledge_threshold_parking?: number | null
          logo_url?: string | null
          name: string
          phone_number?: string | null
          primary_color?: string | null
          secondary_color?: string | null
          slug: string
          sms_from_number?: string | null
          sms_status_updates?: boolean
          stripe_account_id?: string | null
          stripe_onboarding_complete?: boolean
          tagline?: string | null
          tap_to_pay_enabled?: boolean
          tier?: Database["public"]["Enums"]["restaurant_tier"]
          timezone?: string
          trial_ends_at?: string | null
          updated_at?: string
          voice_agent_closed_greeting?: string | null
          voice_agent_greeting?: string | null
          voice_agent_name?: string | null
          voice_agent_tone?: string
          voice_discount_enabled?: boolean
          voice_discount_senior_bps?: number | null
          voice_discount_veterans_bps?: number | null
          voice_id?: string | null
          website_url?: string | null
        }
        Update: {
          alcohol_enabled?: boolean
          announce_specials_in_greeting?: boolean
          beverage_console_enabled?: boolean
          callback_sla_minutes?: number
          carrier_markup_bps?: number
          created_at?: string
          demo_orders_hidden_before?: string | null
          display_name?: string | null
          font?: string | null
          id?: string
          is_active?: boolean
          knowledge_threshold_about?: number | null
          knowledge_threshold_catering?: number | null
          knowledge_threshold_dietary?: number | null
          knowledge_threshold_faq?: number | null
          knowledge_threshold_location?: number | null
          knowledge_threshold_menu_detail?: number | null
          knowledge_threshold_other?: number | null
          knowledge_threshold_parking?: number | null
          logo_url?: string | null
          name?: string
          phone_number?: string | null
          primary_color?: string | null
          secondary_color?: string | null
          slug?: string
          sms_from_number?: string | null
          sms_status_updates?: boolean
          stripe_account_id?: string | null
          stripe_onboarding_complete?: boolean
          tagline?: string | null
          tap_to_pay_enabled?: boolean
          tier?: Database["public"]["Enums"]["restaurant_tier"]
          timezone?: string
          trial_ends_at?: string | null
          updated_at?: string
          voice_agent_closed_greeting?: string | null
          voice_agent_greeting?: string | null
          voice_agent_name?: string | null
          voice_agent_tone?: string
          voice_discount_enabled?: boolean
          voice_discount_senior_bps?: number | null
          voice_discount_veterans_bps?: number | null
          voice_id?: string | null
          website_url?: string | null
        }
        Relationships: []
      }
      sms_messages: {
        Row: {
          body: string
          created_at: string
          customer_id: string | null
          delivered_at: string | null
          direction: Database["public"]["Enums"]["sms_direction"]
          error_code: string | null
          error_message: string | null
          from_number: string
          id: string
          order_id: string | null
          purpose: Database["public"]["Enums"]["sms_purpose"]
          restaurant_id: string
          sent_at: string | null
          to_number: string
          twilio_sid: string | null
          twilio_status: string | null
        }
        Insert: {
          body: string
          created_at?: string
          customer_id?: string | null
          delivered_at?: string | null
          direction: Database["public"]["Enums"]["sms_direction"]
          error_code?: string | null
          error_message?: string | null
          from_number: string
          id?: string
          order_id?: string | null
          purpose?: Database["public"]["Enums"]["sms_purpose"]
          restaurant_id: string
          sent_at?: string | null
          to_number: string
          twilio_sid?: string | null
          twilio_status?: string | null
        }
        Update: {
          body?: string
          created_at?: string
          customer_id?: string | null
          delivered_at?: string | null
          direction?: Database["public"]["Enums"]["sms_direction"]
          error_code?: string | null
          error_message?: string | null
          from_number?: string
          id?: string
          order_id?: string | null
          purpose?: Database["public"]["Enums"]["sms_purpose"]
          restaurant_id?: string
          sent_at?: string | null
          to_number?: string
          twilio_sid?: string | null
          twilio_status?: string | null
        }
        Relationships: [
          {
            foreignKeyName: "sms_messages_customer_id_fkey"
            columns: ["customer_id"]
            isOneToOne: false
            referencedRelation: "customers"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "sms_messages_order_id_fkey"
            columns: ["order_id"]
            isOneToOne: false
            referencedRelation: "orders"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "sms_messages_restaurant_id_fkey"
            columns: ["restaurant_id"]
            isOneToOne: false
            referencedRelation: "restaurants"
            referencedColumns: ["id"]
          },
        ]
      }
      staff: {
        Row: {
          created_at: string
          id: string
          is_active: boolean
          restaurant_id: string
          role: Database["public"]["Enums"]["staff_role"]
          updated_at: string
          user_id: string
        }
        Insert: {
          created_at?: string
          id?: string
          is_active?: boolean
          restaurant_id: string
          role?: Database["public"]["Enums"]["staff_role"]
          updated_at?: string
          user_id: string
        }
        Update: {
          created_at?: string
          id?: string
          is_active?: boolean
          restaurant_id?: string
          role?: Database["public"]["Enums"]["staff_role"]
          updated_at?: string
          user_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "staff_restaurant_id_fkey"
            columns: ["restaurant_id"]
            isOneToOne: false
            referencedRelation: "restaurants"
            referencedColumns: ["id"]
          },
        ]
      }
      voice_calls: {
        Row: {
          cost_cents: number | null
          created_at: string
          customer_phone: string | null
          duration_seconds: number | null
          ended_at: string | null
          ended_reason: string | null
          id: string
          order_id: string | null
          raw_payload: Json | null
          recording_url: string | null
          restaurant_id: string
          started_at: string | null
          transcript: string | null
          vapi_call_id: string
        }
        Insert: {
          cost_cents?: number | null
          created_at?: string
          customer_phone?: string | null
          duration_seconds?: number | null
          ended_at?: string | null
          ended_reason?: string | null
          id?: string
          order_id?: string | null
          raw_payload?: Json | null
          recording_url?: string | null
          restaurant_id: string
          started_at?: string | null
          transcript?: string | null
          vapi_call_id: string
        }
        Update: {
          cost_cents?: number | null
          created_at?: string
          customer_phone?: string | null
          duration_seconds?: number | null
          ended_at?: string | null
          ended_reason?: string | null
          id?: string
          order_id?: string | null
          raw_payload?: Json | null
          recording_url?: string | null
          restaurant_id?: string
          started_at?: string | null
          transcript?: string | null
          vapi_call_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "voice_calls_order_id_fkey"
            columns: ["order_id"]
            isOneToOne: false
            referencedRelation: "orders"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "voice_calls_restaurant_id_fkey"
            columns: ["restaurant_id"]
            isOneToOne: false
            referencedRelation: "restaurants"
            referencedColumns: ["id"]
          },
        ]
      }
    }
    Views: {
      [_ in never]: never
    }
    Functions: {
      admin_create_reservation: {
        Args: {
          p_customer_name: string
          p_customer_phone: string
          p_location_id: string
          p_party_size: number
          p_requested_for: string
          p_restaurant_id: string
          p_seating_preference?: string
          p_special_requests?: string
        }
        Returns: string
      }
      advance_station_lines: {
        Args: {
          p_current_status: string
          p_order_id: string
          p_station: Database["public"]["Enums"]["kds_station"]
        }
        Returns: {
          line_advanced: boolean
          order_transition: string
        }[]
      }
      check_reservation_availability: {
        Args: {
          p_location_id: string
          p_party_size: number
          p_requested_for: string
          p_seating_preference?: string
        }
        Returns: Json
      }
      create_pending_card_order: {
        Args: {
          p_created_by_staff_id: string
          p_customer_name: string
          p_customer_phone: string
          p_delivery_address: Json
          p_delivery_fee_cents: number
          p_discount_bps?: number
          p_discount_cents?: number
          p_discount_note?: string
          p_discount_type?: Database["public"]["Enums"]["discount_type"]
          p_fulfillment: Database["public"]["Enums"]["fulfillment_type"]
          p_items: Json
          p_location_id: string
          p_notes: string
          p_restaurant_id: string
          p_subtotal_cents: number
          p_tax_cents: number
          p_tip_cents?: number
        }
        Returns: string
      }
      finalize_cash_order: {
        Args: {
          p_created_by_staff_id: string
          p_customer_name: string
          p_customer_phone: string
          p_delivery_address: Json
          p_delivery_fee_cents: number
          p_discount_bps?: number
          p_discount_cents?: number
          p_discount_note?: string
          p_discount_type?: Database["public"]["Enums"]["discount_type"]
          p_fulfillment: Database["public"]["Enums"]["fulfillment_type"]
          p_items: Json
          p_location_id: string
          p_notes: string
          p_restaurant_id: string
          p_subtotal_cents: number
          p_tax_cents: number
          p_tip_cents?: number
        }
        Returns: string
      }
      finalize_voice_order: {
        Args: {
          p_customer_name: string
          p_delivery_address: Json
          p_delivery_fee_cents: number
          p_discount_bps?: number
          p_discount_cents?: number
          p_discount_note?: string
          p_discount_type?: Database["public"]["Enums"]["discount_type"]
          p_fulfillment: Database["public"]["Enums"]["fulfillment_type"]
          p_items: Json
          p_subtotal_cents: number
          p_tax_cents: number
          p_tip_cents?: number
          p_vapi_call_id: string
        }
        Returns: string
      }
      find_available_table: {
        Args: {
          p_location_id: string
          p_party_size: number
          p_requested_for: string
          p_seating_preference?: string
        }
        Returns: string
      }
      find_reservations_due_for_reminder: {
        Args: never
        Returns: {
          customer_id: string
          customer_name: string
          customer_phone: string
          duration_minutes: number
          id: string
          location_id: string
          party_size: number
          requested_for: string
          restaurant_id: string
        }[]
      }
      find_stale_pending_payments: {
        Args: { stale_minutes: number }
        Returns: {
          created_at: string
          customer_phone: string
          id: string
          restaurant_id: string
          total_cents: number
        }[]
      }
      generate_payment_short_code: { Args: never; Returns: string }
      get_order_for_payment: { Args: { p_short_code: string }; Returns: Json }
      get_paid_order_totals: { Args: { p_order_id: string }; Returns: Json }
      get_public_menu_by_slug: { Args: { p_slug: string }; Returns: Json }
      get_restaurant_branding: {
        Args: { p_order_id: string }
        Returns: {
          display_name: string
          font: string
          logo_url: string
          name: string
          primary_color: string
          restaurant_id: string
          secondary_color: string
          tagline: string
        }[]
      }
      is_platform_admin: { Args: never; Returns: boolean }
      knowledge_lookup: {
        Args: {
          p_category?: string
          p_limit?: number
          p_menu_item_id?: string
          p_query_embedding: string
          p_restaurant_id: string
        }
        Returns: {
          chunk_id: string
          content: string
          similarity: number
          source_category: string
          source_id: string
          source_title: string
        }[]
      }
      knowledge_replace_chunks: {
        Args: { p_chunks: Json; p_source_id: string }
        Returns: number
      }
      list_restaurant_staff: {
        Args: { p_restaurant_id: string }
        Returns: {
          created_at: string
          email: string
          is_active: boolean
          last_sign_in_at: string
          role: Database["public"]["Enums"]["staff_role"]
          staff_id: string
          user_id: string
        }[]
      }
      lookup_auth_user_by_email: { Args: { p_email: string }; Returns: string }
      next_order_number: { Args: { p_restaurant_id: string }; Returns: number }
      reservation_within_operating_hours: {
        Args: { p_location_id: string; p_requested_for: string }
        Returns: boolean
      }
      user_owned_restaurant_ids: { Args: never; Returns: string[] }
      user_restaurant_ids: { Args: never; Returns: string[] }
      vapi_create_reservation: {
        Args: {
          p_customer_name: string
          p_party_size: number
          p_requested_for: string
          p_seating_preference?: string
          p_special_requests?: string
          p_vapi_call_id: string
        }
        Returns: string
      }
    }
    Enums: {
      carrier_provider: "doordash" | "uber_direct" | "self_delivery"
      discount_type: "none" | "senior" | "veterans" | "custom"
      fulfillment_type: "pickup" | "delivery" | "dine_in"
      kds_station: "kitchen" | "beverage"
      knowledge_index_status: "pending" | "indexing" | "ready" | "error"
      knowledge_source_category:
        | "faq"
        | "dietary"
        | "catering"
        | "parking"
        | "location"
        | "menu_detail"
        | "about"
        | "other"
      order_status:
        | "pending_payment"
        | "paid"
        | "preparing"
        | "ready"
        | "completed"
        | "cancelled"
        | "failed"
      payment_event_kind: "stripe_webhook" | "cash_at_counter" | "stripe_refund"
      payment_method: "cash" | "card"
      reservation_status:
        | "confirmed"
        | "reminded"
        | "seated"
        | "completed"
        | "no_show"
        | "cancelled"
      restaurant_tier: "pilot" | "starter" | "pro" | "enterprise"
      sms_direction: "outbound" | "inbound"
      sms_purpose:
        | "payment_link"
        | "order_preparing"
        | "order_ready"
        | "order_completed"
        | "reservation_confirmation"
        | "reservation_reminder"
        | "other"
        | "order_confirmed"
        | "order_cancelled"
      staff_role: "owner" | "manager" | "staff"
    }
    CompositeTypes: {
      [_ in never]: never
    }
  }
}

type DatabaseWithoutInternals = Omit<Database, "__InternalSupabase">

type DefaultSchema = DatabaseWithoutInternals[Extract<keyof Database, "public">]

export type Tables<
  DefaultSchemaTableNameOrOptions extends
    | keyof (DefaultSchema["Tables"] & DefaultSchema["Views"])
    | { schema: keyof DatabaseWithoutInternals },
  TableName extends DefaultSchemaTableNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals
  }
    ? keyof (DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"] &
        DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Views"])
    : never = never,
> = DefaultSchemaTableNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals
}
  ? (DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"] &
      DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Views"])[TableName] extends {
      Row: infer R
    }
    ? R
    : never
  : DefaultSchemaTableNameOrOptions extends keyof (DefaultSchema["Tables"] &
        DefaultSchema["Views"])
    ? (DefaultSchema["Tables"] &
        DefaultSchema["Views"])[DefaultSchemaTableNameOrOptions] extends {
        Row: infer R
      }
      ? R
      : never
    : never

export type TablesInsert<
  DefaultSchemaTableNameOrOptions extends
    | keyof DefaultSchema["Tables"]
    | { schema: keyof DatabaseWithoutInternals },
  TableName extends DefaultSchemaTableNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals
  }
    ? keyof DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"]
    : never = never,
> = DefaultSchemaTableNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals
}
  ? DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"][TableName] extends {
      Insert: infer I
    }
    ? I
    : never
  : DefaultSchemaTableNameOrOptions extends keyof DefaultSchema["Tables"]
    ? DefaultSchema["Tables"][DefaultSchemaTableNameOrOptions] extends {
        Insert: infer I
      }
      ? I
      : never
    : never

export type TablesUpdate<
  DefaultSchemaTableNameOrOptions extends
    | keyof DefaultSchema["Tables"]
    | { schema: keyof DatabaseWithoutInternals },
  TableName extends DefaultSchemaTableNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals
  }
    ? keyof DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"]
    : never = never,
> = DefaultSchemaTableNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals
}
  ? DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"][TableName] extends {
      Update: infer U
    }
    ? U
    : never
  : DefaultSchemaTableNameOrOptions extends keyof DefaultSchema["Tables"]
    ? DefaultSchema["Tables"][DefaultSchemaTableNameOrOptions] extends {
        Update: infer U
      }
      ? U
      : never
    : never

export type Enums<
  DefaultSchemaEnumNameOrOptions extends
    | keyof DefaultSchema["Enums"]
    | { schema: keyof DatabaseWithoutInternals },
  EnumName extends DefaultSchemaEnumNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals
  }
    ? keyof DatabaseWithoutInternals[DefaultSchemaEnumNameOrOptions["schema"]]["Enums"]
    : never = never,
> = DefaultSchemaEnumNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals
}
  ? DatabaseWithoutInternals[DefaultSchemaEnumNameOrOptions["schema"]]["Enums"][EnumName]
  : DefaultSchemaEnumNameOrOptions extends keyof DefaultSchema["Enums"]
    ? DefaultSchema["Enums"][DefaultSchemaEnumNameOrOptions]
    : never

export type CompositeTypes<
  PublicCompositeTypeNameOrOptions extends
    | keyof DefaultSchema["CompositeTypes"]
    | { schema: keyof DatabaseWithoutInternals },
  CompositeTypeName extends PublicCompositeTypeNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals
  }
    ? keyof DatabaseWithoutInternals[PublicCompositeTypeNameOrOptions["schema"]]["CompositeTypes"]
    : never = never,
> = PublicCompositeTypeNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals
}
  ? DatabaseWithoutInternals[PublicCompositeTypeNameOrOptions["schema"]]["CompositeTypes"][CompositeTypeName]
  : PublicCompositeTypeNameOrOptions extends keyof DefaultSchema["CompositeTypes"]
    ? DefaultSchema["CompositeTypes"][PublicCompositeTypeNameOrOptions]
    : never

export const Constants = {
  graphql_public: {
    Enums: {},
  },
  public: {
    Enums: {
      carrier_provider: ["doordash", "uber_direct", "self_delivery"],
      discount_type: ["none", "senior", "veterans", "custom"],
      fulfillment_type: ["pickup", "delivery", "dine_in"],
      kds_station: ["kitchen", "beverage"],
      knowledge_index_status: ["pending", "indexing", "ready", "error"],
      knowledge_source_category: [
        "faq",
        "dietary",
        "catering",
        "parking",
        "location",
        "menu_detail",
        "about",
        "other",
      ],
      order_status: [
        "pending_payment",
        "paid",
        "preparing",
        "ready",
        "completed",
        "cancelled",
        "failed",
      ],
      payment_event_kind: [
        "stripe_webhook",
        "cash_at_counter",
        "stripe_refund",
      ],
      payment_method: ["cash", "card"],
      reservation_status: [
        "confirmed",
        "reminded",
        "seated",
        "completed",
        "no_show",
        "cancelled",
      ],
      restaurant_tier: ["pilot", "starter", "pro", "enterprise"],
      sms_direction: ["outbound", "inbound"],
      sms_purpose: [
        "payment_link",
        "order_preparing",
        "order_ready",
        "order_completed",
        "reservation_confirmation",
        "reservation_reminder",
        "other",
        "order_confirmed",
        "order_cancelled",
      ],
      staff_role: ["owner", "manager", "staff"],
    },
  },
} as const

